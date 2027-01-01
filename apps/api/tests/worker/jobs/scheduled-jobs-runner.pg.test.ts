// SPDX-License-Identifier: AGPL-3.0-only
import { afterAll, beforeEach, expect, mock, test } from "bun:test"
import {
  createDb,
  projects,
  scheduled_job_runs,
  scheduled_jobs,
  users,
} from "@ploydok/db"
import {
  createScheduledJobRun,
  getScheduledJobStats,
  listJobRunSummaries,
  listRecentRunsByJob,
  purgeScheduledJobRuns,
} from "@ploydok/db/queries"
import { eq } from "drizzle-orm"
import { nanoid } from "nanoid"

const dispatched: Array<{ event: string; detail: unknown }> = []
mock.module("../../../src/notify/index", () => ({
  dispatch: async (
    _db: unknown,
    _redis: unknown,
    event: string,
    payload: { errorMessage?: string }
  ) => {
    dispatched.push({ event, detail: payload.errorMessage })
  },
}))

const { runScheduledJobNow, runScheduledJobsTick } =
  await import("../../../src/worker/jobs/scheduled-jobs-runner")

const enabled = Boolean(process.env.DATABASE_URL)
const db = enabled ? createDb(process.env.DATABASE_URL!) : (null as never)
const suffix = nanoid(8)
const userId = `cron-user-${suffix}`
const orgId = `cron-org-${suffix}`
const jobId = `cron-job-${suffix}`
let exitCode = 0

const agent = {
  containerCreate: async () => ({ containerId: "a".repeat(64) }),
  containerStart: async () => ({}),
  containerStop: async () => ({}),
  containerRemove: async () => ({}),
  containerExec: () => ({
    send: () => {},
    close: () => {},
    events: (async function* () {
      yield { exit: { code: exitCode } }
    })(),
  }),
} as never

const readJob = async () =>
  (await db.select().from(scheduled_jobs).where(eq(scheduled_jobs.id, jobId)))[0]!

beforeEach(async () => {
  if (!enabled) return
  dispatched.length = 0
  exitCode = 0
  await db.delete(users).where(eq(users.id, userId))
  await db.insert(users).values({
    id: userId,
    email: `${userId}@example.test`,
    display_name: "Cron",
    created_at: new Date(),
    updated_at: new Date(),
  } as never)
  await db.insert(projects).values({
    id: orgId,
    owner_id: userId,
    name: orgId,
    slug: orgId.toLowerCase(),
    network_name: "test-net",
    created_at: new Date(),
    updated_at: new Date(),
  } as never)
  await db.insert(scheduled_jobs).values({
    id: jobId,
    org_id: orgId,
    name: "nightly",
    schedule_cron: "0 3 * * *",
    kind: "container_run",
    image: "alpine:3.20",
    command: ["true"],
    failure_threshold: 2,
  })
})

afterAll(async () => {
  if (!enabled) return
  await db.delete(projects).where(eq(projects.id, orgId))
  await db.delete(users).where(eq(users.id, userId))
})

test.skipIf(!enabled)("a run later than the grace period is missed, not started", async () => {
  await db
    .update(scheduled_jobs)
    .set({ next_run_at: new Date("2026-01-10T03:00:00Z") })
    .where(eq(scheduled_jobs.id, jobId))
  const now = new Date("2026-01-10T03:20:00Z")
  await runScheduledJobsTick(db, agent, now)

  const [run, ...others] = await listJobRunSummaries(db, jobId, 10)
  expect(others).toEqual([])
  expect(run).toMatchObject({
    status: "missed",
    scheduled_for: new Date("2026-01-10T03:00:00Z"),
  })
  const job = await readJob()
  expect(job.next_run_at).toEqual(new Date("2026-01-11T03:00:00Z"))
  expect(job.last_run_status).toBe("missed")
  expect(job.failure_streak).toBe(1)
})

test.skipIf(!enabled)("alerts once when the incident opens and once when it closes", async () => {
  const run = () => runScheduledJobNow(db, agent, jobId, { source: "manual" })
  exitCode = 3
  await run()
  expect(dispatched).toEqual([])
  await run()
  await run()
  expect(dispatched).toEqual([{ event: "cron.failed", detail: "Exit code 3" }])
  exitCode = 0
  await run()
  await run()
  expect(dispatched.map((item) => item.event)).toEqual([
    "cron.failed",
    "cron.recovered",
  ])
  expect(await getScheduledJobStats(db, jobId)).toMatchObject({
    succeeded: 2,
    failed: 3,
    missed: 0,
  })
})

test.skipIf(!enabled)("closes a run left behind by a stopped process", async () => {
  await createScheduledJobRun(db, {
    job_id: jobId,
    started_at: new Date(Date.now() - 3_600_000),
    status: "running",
  })
  await runScheduledJobsTick(db, agent)
  const [run] = await listJobRunSummaries(db, jobId, 1)
  expect(run?.status).toBe("timeout")
})

test.skipIf(!enabled)("lists the newest runs per job and purges the rest", async () => {
  const now = Date.now()
  for (let age = 0; age < 5; age++) {
    await createScheduledJobRun(db, {
      job_id: jobId,
      started_at: new Date(now - age * 60_000),
      finished_at: new Date(now - age * 60_000 + 2_000),
      status: "succeeded",
    })
  }
  const recent = (await listRecentRunsByJob(db, [jobId], 3)).get(jobId)!
  expect(recent.map((run) => now - run.started_at.getTime())).toEqual([
    0, 60_000, 120_000,
  ])
  expect((await getScheduledJobStats(db, jobId)).p95_seconds).toBe(2)

  await purgeScheduledJobRuns(db, new Date(now - 90_000), 1000)
  expect(await listJobRunSummaries(db, jobId, 10)).toHaveLength(2)
  await purgeScheduledJobRuns(db, new Date(0), 1)
  const left = await db
    .select()
    .from(scheduled_job_runs)
    .where(eq(scheduled_job_runs.job_id, jobId))
  expect(left).toHaveLength(1)
})
