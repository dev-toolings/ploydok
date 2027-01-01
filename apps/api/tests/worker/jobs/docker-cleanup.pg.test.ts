// SPDX-License-Identifier: AGPL-3.0-only
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test"
import { eq, inArray } from "drizzle-orm"
import { app_delete_jobs, system_jobs, users } from "@ploydok/db"
import type { Db } from "@ploydok/db"
import type { Queue } from "bullmq"
import { makeTestDb, TEST_PG_URL } from "../../helpers/db-helpers"
import { eventBus } from "../../../src/worker/event-bus"
import { requestCleanupIfNeeded } from "../../../src/worker/jobs/docker-cleanup"

describe.skipIf(!TEST_PG_URL)("Automatic Docker cleanup (Postgres)", () => {
  // Years before any row another suite leaves in the shared test database.
  const APP_ID = "docker-cleanup-app"
  const STARTED = "2020-03-10T08:00:00Z"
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
    await db.delete(app_delete_jobs).where(eq(app_delete_jobs.app_id, APP_ID))
  })

  const check = (pct: number, at = "2020-03-10T08:05:00Z", startedAt = STARTED) =>
    requestCleanupIfNeeded(db, queue, {
      startedAt: new Date(startedAt),
      now: new Date(at),
      usagePct: async () => pct,
    })
  const halfMinuteBefore = (at: string) => new Date(Date.parse(at) - 30_000)
  const finish = (id: string, docker: string, at = "2020-03-10T08:06:00Z") =>
    db
      .update(system_jobs)
      .set({
        status: "succeeded",
        claimed_at: halfMinuteBefore(at),
        finished_at: new Date(at),
        result: { docker: { status: docker } },
      })
      .where(eq(system_jobs.id, id))
  const addJob = (values: Partial<typeof system_jobs.$inferInsert>) =>
    db.insert(system_jobs).values({ id: "docker-cleanup-row", kind: "gc.docker", ...values })
  const cleanedAt = (at: string, options: object = {}) =>
    addJob({
      status: "succeeded",
      options,
      claimed_at: halfMinuteBefore(at),
      finished_at: new Date(at),
      result: { docker: { status: "succeeded" } },
    })
  const deletedAt = (at: string, status: "succeeded" | "failed" = "succeeded") =>
    db.insert(app_delete_jobs).values({
      id: "docker-cleanup-delete", app_id: APP_ID, status, finished_at: new Date(at),
    })
  const job = async (id: string) =>
    (await db.select().from(system_jobs).where(eq(system_jobs.id, id)))[0]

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

  it("cleans once after an API start, 10 minutes later", async () => {
    await cleanedAt("2020-03-10T08:04:00Z")
    expect(await check(10, "2020-03-10T08:09:59Z")).toBeNull()
    const id = await check(10, "2020-03-10T08:10:00Z")
    expect(await job(id!)).toMatchObject({ source: "cron:gc", options: {} })
    await finish(id!, "succeeded", "2020-03-10T08:11:00Z")
    expect(await check(10, "2020-03-10T08:15:00Z")).toBeNull()
    expect(await check(10, "2020-03-10T20:00:00Z")).toBeNull()
  })

  it("cleans again when an app was deleted while a pass was running", async () => {
    await cleanedAt("2020-03-10T09:01:00Z")
    await deletedAt("2020-03-10T09:00:45Z")
    expect(await check(10, "2020-03-10T09:05:00Z")).not.toBeNull()
  })

  it("cleans after a successful app deletion, but not during a rollout", async () => {
    await cleanedAt("2020-03-10T09:00:00Z")
    await deletedAt("2020-03-10T09:01:00Z")
    const restarted = "2020-03-10T09:02:00Z"
    expect(await check(10, "2020-03-10T09:07:00Z", restarted)).toBeNull()
    expect(await check(10, "2020-03-10T09:07:00Z")).not.toBeNull()
  })

  it("ignores a deletion that failed", async () => {
    await cleanedAt("2020-03-10T09:00:00Z")
    await deletedAt("2020-03-10T09:01:00Z", "failed")
    expect(await check(10, "2020-03-10T09:05:00Z")).toBeNull()
  })

  it("cleans every day after 23:50 UTC, even when the check comes late", async () => {
    await cleanedAt("2020-03-10T09:00:00Z")
    expect(await check(10, "2020-03-10T23:49:59Z")).toBeNull()
    expect(await check(10, "2020-03-11T03:00:00Z")).not.toBeNull()
  })

  it("asks again after a pass that was skipped or cancelled", async () => {
    const skipped = await check(10, "2020-03-10T09:00:00Z")
    await finish(skipped!, "skipped_active_builds", "2020-03-10T09:01:00Z")
    const cancelled = await check(10, "2020-03-10T09:05:00Z")
    expect(cancelled).not.toBeNull()
    await db
      .update(system_jobs)
      .set({ status: "cancelled", finished_at: new Date("2020-03-10T09:06:00Z") })
      .where(eq(system_jobs.id, cancelled!))
    expect(await check(10, "2020-03-10T09:10:00Z")).not.toBeNull()
  })

  it("does not count a partial selection as a cleanup", async () => {
    await cleanedAt("2020-03-10T09:00:00Z", {
      selection: { containers: [], images: ["sha256:a"], networks: [], caches: [] },
    })
    expect(await check(10, "2020-03-10T09:05:00Z")).not.toBeNull()
  })

  it.each(["pending", "running"] as const)("never adds a job to a %s one", async (status) => {
    await addJob({
      status,
      queued_at: new Date("2020-03-10T09:00:00Z"),
      claimed_at: status === "running" ? new Date("2020-03-10T09:00:00Z") : null,
    })
    expect(await check(10, "2020-03-10T10:00:00Z")).toBeNull()
    expect(await check(90, "2020-03-10T10:00:00Z")).toBeNull()
  })

  it.each(["pending", "running"] as const)("closes a %s job left by a dead process", async (status) => {
    await addJob({
      status,
      queued_at: new Date("2020-03-10T09:00:00Z"),
      claimed_at: status === "running" ? new Date("2020-03-10T09:00:00Z") : null,
      // Stopped after the Docker stage: the pass is still not complete.
      result: { docker: { status: "succeeded" } },
    })
    expect(await check(10, "2020-03-10T10:00:01Z")).not.toBeNull()
    expect(await job("docker-cleanup-row")).toMatchObject({ status: "cancelled" })
  })

  it("waits one hour after a failure", async () => {
    await addJob({ status: "failed", finished_at: new Date("2020-03-10T09:00:00Z") })
    expect(await check(10, "2020-03-10T09:59:59Z")).toBeNull()
    expect(await check(90, "2020-03-10T09:59:59Z")).toBeNull()
    expect(await check(10, "2020-03-10T10:00:00Z")).not.toBeNull()
  })

  it("applies the pause after a success to disk pressure only", async () => {
    await cleanedAt("2020-03-10T09:00:00Z")
    expect(await check(90, "2020-03-10T09:30:00Z")).toBeNull()
    await deletedAt("2020-03-10T09:31:00Z")
    const id = await check(90, "2020-03-10T09:35:00Z")
    expect((await job(id!))?.source).toBe("cron:gc")
  })

  it("marks a pass under pressure as such, even when one is owed", async () => {
    const id = await check(75, "2020-03-10T09:00:00Z")
    expect((await job(id!))?.source).toBe("system")
  })

  it("sends no notification for an owed pass", async () => {
    const at = new Date()
    await db.insert(users).values({
      id: "owed-admin", email: "owed-admin@example.test", display_name: "owed-admin",
      is_instance_admin: true, created_at: at, updated_at: at,
    })
    try {
      expect(await check(10, "2020-03-10T09:00:00Z")).not.toBeNull()
      expect(eventBus.replay("user:owed-admin", 5)).toEqual([])
    } finally {
      await db.delete(users).where(eq(users.id, "owed-admin"))
    }
  })
})
