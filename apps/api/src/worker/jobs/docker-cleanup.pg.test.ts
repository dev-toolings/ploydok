// SPDX-License-Identifier: AGPL-3.0-only
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test"
import { eq, inArray } from "drizzle-orm"
import { system_jobs, users } from "@ploydok/db"
import type { Db } from "@ploydok/db"
import type { Queue } from "bullmq"
import { makeTestDb, TEST_PG_URL } from "../../test/db-helpers"
import { eventBus } from "../event-bus"
import { cleanupUnderPressure } from "./docker-cleanup"

describe.skipIf(!TEST_PG_URL)("Docker cleanup under disk pressure (Postgres)", () => {
  let db: Db
  let cleanup: () => Promise<void>
  const queue = {
    name: "gc.docker",
    add: async () => ({ id: "job" }),
  } as unknown as Queue

  beforeAll(async () => {
    ;({ db, cleanup } = await makeTestDb())
  })
  afterAll(() => cleanup())
  beforeEach(async () => {
    await db.delete(system_jobs).where(eq(system_jobs.kind, "gc.docker"))
  })

  const check = (pct: number) => cleanupUnderPressure(db, queue, async () => pct)
  const finish = (id: string, docker: string) =>
    db
      .update(system_jobs)
      .set({ status: "succeeded", finished_at: new Date(), result: { docker: { status: docker } } })
      .where(eq(system_jobs.id, id))

  it("tells the instance administrators only", async () => {
    const at = new Date()
    for (const [id, admin] of [["pressure-admin", true], ["pressure-member", false]] as const)
      await db.insert(users).values({
        id, email: `${id}@example.test`, display_name: id,
        is_instance_admin: admin, created_at: at, updated_at: at,
      })
    try {
      expect(await check(76)).not.toBeNull()
      expect(eventBus.replay("user:pressure-admin", 5)).toMatchObject([
        { type: "system.disk.pressure", data: { pct: 76 } },
      ])
      expect(eventBus.replay("user:pressure-member", 5)).toEqual([])
    } finally {
      await db.delete(users).where(inArray(users.id, ["pressure-admin", "pressure-member"]))
    }
  })

  it("stays idle below the threshold", async () => {
    expect(await check(74)).toBeNull()
  })

  it("asks once, then again only if a build made the pass skip", async () => {
    const first = await check(75)
    expect(first).not.toBeNull()
    expect(await check(90)).toBeNull()

    await finish(first!, "skipped_active_builds")
    const second = await check(90)
    expect(second).not.toBeNull()

    await finish(second!, "succeeded")
    expect(await check(90)).toBeNull()
  })
})
