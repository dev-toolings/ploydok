// SPDX-License-Identifier: AGPL-3.0-only
import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import { eq } from "drizzle-orm"
import { nanoid } from "nanoid"
import { backups, createDb, databases, projects, users } from "@ploydok/db"
import type { Db } from "@ploydok/db"
import { makeTestDb, TEST_PG_URL } from "../helpers/db-helpers"
import { failAbandonedBackups, withBackupOwnership } from "../../src/backups/ownership"

const skip = !TEST_PG_URL
if (skip) console.log("[ownership.pg] PLOYDOK_TEST_PG_URL not set: skipping")

describe.skipIf(skip)("backup ownership (Postgres)", () => {
  let db: Db
  let cleanup: () => Promise<void>
  const id = `ownership-${nanoid(8)}`

  beforeAll(async () => {
    ;({ db, cleanup } = await makeTestDb())
    const now = new Date()
    await db.insert(users).values({
      id,
      email: `${id}@example.test`,
      display_name: "Ownership Test",
      created_at: now,
      updated_at: now,
    })
    await db.insert(projects).values({
      id, owner_id: id, name: "Ownership Test", slug: id, created_at: now,
    })
    await db.insert(databases).values({
      id, project_id: id, kind: "postgres", version: "16", name: id,
      plan: "small", volume_name: id, created_at: now,
    })
  })

  afterAll(async () => {
    await db.delete(backups).where(eq(backups.database_id, id)).catch(() => undefined)
    await db.delete(users).where(eq(users.id, id)).catch(() => undefined)
    await cleanup()
  })

  const status = async (backupId: string) =>
    (await db.select().from(backups).where(eq(backups.id, backupId)))[0]?.status

  /** Start more backups than the pool has connections, all left running. */
  async function start(owner: Db, count: number) {
    let finish = () => {}
    const finished = new Promise<void>((resolve) => (finish = resolve))
    const ids: string[] = []
    let ready = () => {}
    const started = new Promise<void>((resolve) => (ready = resolve))
    const runs = Array.from({ length: count }, () =>
      withBackupOwnership(owner, async (backupId) => {
        await owner.insert(backups).values({
          id: backupId, database_id: id, destination_kind: "local",
          location: `/tmp/${backupId}`, status: "running",
          // An old start must not matter: long backups are legitimate.
          started_at: new Date(Date.now() - 48 * 3_600_000),
        })
        ids.push(backupId)
        if (ids.length === count) ready()
        await finished
        await owner.update(backups).set({ status: "succeeded" }).where(eq(backups.id, backupId))
      })
    )
    await started
    return { ids, finish, runs }
  }

  it("leaves live backups alone and lets them finish", async () => {
    const live = await start(db, 12)
    await failAbandonedBackups(db)
    for (const backupId of live.ids) expect(await status(backupId)).toBe("running")
    live.finish()
    await Promise.all(live.runs)
    await failAbandonedBackups(db)
    for (const backupId of live.ids) expect(await status(backupId)).toBe("succeeded")
  })

  it("fails the backups of a process that died", async () => {
    const owner = createDb(TEST_PG_URL!)
    const lost = await start(owner, 2)
    for (const run of lost.runs) run.catch(() => undefined)
    await failAbandonedBackups(db)
    expect(await status(lost.ids[0]!)).toBe("running")
    await owner.$client.end({ timeout: 0 })
    // PostgreSQL needs a moment to notice the closed connection.
    for (let i = 0; i < 50 && (await status(lost.ids[0]!)) === "running"; i++) {
      await failAbandonedBackups(db)
      await Bun.sleep(100)
    }
    for (const backupId of lost.ids) expect(await status(backupId)).toBe("failed")
    lost.finish()
  })
})
