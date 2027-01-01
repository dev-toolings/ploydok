// SPDX-License-Identifier: AGPL-3.0-only
import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import { eq } from "drizzle-orm"
import { nanoid } from "nanoid"
import { apps, builds, projects, users } from "@ploydok/db"
import type { Db } from "@ploydok/db"
import { makeTestDb, TEST_PG_URL } from "../helpers/db-helpers"
import { reconcileOrphanedPendingDeploys } from "../../src/worker/queue-deploy-reconciliation"

const skip = !TEST_PG_URL
if (skip)
  console.log("[queue-deploy-reconciliation.pg] PLOYDOK_TEST_PG_URL not set: skipping")

// The mocked suite never reaches the driver, which is where Date parameters fail.
describe.skipIf(skip)("pending deploy reconciliation (Postgres)", () => {
  let db: Db
  let cleanup: () => Promise<void>
  const suffix = nanoid(8)
  const id = `reconcile-${suffix}`
  const oldBuild = `reconcile-old-${suffix}`
  const recentBuild = `reconcile-recent-${suffix}`

  beforeAll(async () => {
    ;({ db, cleanup } = await makeTestDb())
    const now = new Date()
    await db.insert(users).values({
      id,
      email: `${id}@example.test`,
      display_name: "Reconcile Test",
      created_at: now,
      updated_at: now,
    })
    await db.insert(projects).values({
      id, owner_id: id, name: "Reconcile Test", slug: id, created_at: now,
    })
    await db.insert(apps).values({
      id, project_id: id, name: "Reconcile Test", slug: id, created_at: now, updated_at: now,
    })
    await db.insert(builds).values([
      { id: oldBuild, app_id: id, queued_at: new Date(now.getTime() - 10 * 60_000) },
      { id: recentBuild, app_id: id, queued_at: now },
    ])
  })

  afterAll(async () => {
    await db.delete(users).where(eq(users.id, id)).catch(() => undefined)
    await cleanup()
  })

  it("fails an old orphan and leaves a recent pending build alone", async () => {
    const now = new Date()
    // Other suites share this database: only our builds count as orphans.
    const getJob = async (buildId: string) =>
      buildId === oldBuild || buildId === recentBuild
        ? undefined
        : { getState: async () => "waiting" }

    expect(await reconcileOrphanedPendingDeploys(db, { getJob }, now)).toBe(1)

    const [old] = await db.select().from(builds).where(eq(builds.id, oldBuild))
    expect(old?.status).toBe("failed")
    expect(old?.finished_at).toEqual(now)
    const [recent] = await db.select().from(builds).where(eq(builds.id, recentBuild))
    expect(recent?.status).toBe("pending")
  })
})
