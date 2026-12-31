// SPDX-License-Identifier: AGPL-3.0-only
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test"
import { eq } from "drizzle-orm"
import { system_jobs } from "@ploydok/db"
import type { Db } from "@ploydok/db"
import type { Queue } from "bullmq"
import { makeTestDb, TEST_PG_URL } from "../../test/db-helpers"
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
  beforeEach(() => db.delete(system_jobs).where(eq(system_jobs.kind, "gc.docker")))

  const check = (pct: number) => cleanupUnderPressure(db, queue, async () => pct)
  const finish = (id: string, docker: string) =>
    db
      .update(system_jobs)
      .set({ status: "succeeded", finished_at: new Date(), result: { docker: { status: docker } } })
      .where(eq(system_jobs.id, id))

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
