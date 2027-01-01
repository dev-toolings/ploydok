// SPDX-License-Identifier: AGPL-3.0-only
import { beforeEach, describe, expect, it, mock } from "bun:test"
import { Hono } from "hono"

const getScheduledJobMock = mock(async (): Promise<Record<string, unknown>> => ({
  id: "job-1",
  org_id: "org-1",
  name: "Job",
}))
const createScheduledJobMock = mock(async () => ({ id: "job-created" }))
const listJobsByOrgMock = mock(async () => [])
const updateScheduledJobMock = mock(async () => ({ id: "job-1" }))
const deleteScheduledJobMock = mock(async () => undefined)
const listRecentJobRunsMock = mock(async (): Promise<unknown[]> => [])
const createScheduledJobRunMock = mock(async () => ({ id: "run-created" }))
const updateScheduledJobRunMock = mock(async () => ({ id: "run-updated" }))
const listDueJobsMock = mock(async () => [])
const listAppVolumesMock = mock(async () => [])

mock.module("@ploydok/db/queries", () => ({
  createScheduledJob: createScheduledJobMock,
  getScheduledJob: getScheduledJobMock,
  listJobsByOrg: listJobsByOrgMock,
  updateScheduledJob: updateScheduledJobMock,
  deleteScheduledJob: deleteScheduledJobMock,
  listRecentJobRuns: listRecentJobRunsMock,
  createScheduledJobRun: createScheduledJobRunMock,
  updateScheduledJobRun: updateScheduledJobRunMock,
  listDueJobs: listDueJobsMock,
  listRecentRunsByJob: mock(async () => new Map()),
  listJobRunSummaries: mock(async () => []),
  getScheduledJobRun: mock(async () => null),
  getScheduledJobStats: mock(async () => null),
  listStaleJobRuns: mock(async () => []),
  lockScheduledJob: mock(async () => null),
  purgeScheduledJobRuns: mock(async () => 0),
  listAppVolumes: listAppVolumesMock,
  getAppForUser: mock(async () => null),
  getMembership: mock(async () => null),
  listEventWebhooks: mock(async () => []),
  getEventWebhook: mock(async () => null),
  createEventWebhook: mock(async () => null),
  updateEventWebhook: mock(async () => null),
  deleteEventWebhook: mock(async () => false),
  listEnabledWebhooksForEvent: mock(async () => []),
}))

const { createScheduledJobsRouter } = await import("../../src/routes/scheduled-jobs")
const { ScheduledJobAlreadyRunningError } =
  await import("../../src/worker/jobs/scheduled-jobs-runner")

const fakeUser = {
  id: "user-1",
  email: "test@example.com",
  display_name: "Test User",
  session_id: "sess-1",
}

function makeDb(
  options: { membershipRows?: Array<Record<string, unknown>> } = {}
) {
  let selectCount = 0
  const membershipRows = options.membershipRows ?? [
    { org_id: "org-1", user_id: fakeUser.id, role: "owner" },
  ]
  return {
    select: mock(() => ({
      from: mock(() => ({
        where: mock(() => ({
          limit: mock(async () => {
            selectCount += 1
            return selectCount % 2 === 1
              ? [{ id: "org-1", slug: "acme" }]
              : membershipRows
          }),
        })),
      })),
    })),
  }
}

type StartJobRun = NonNullable<
  Parameters<typeof createScheduledJobsRouter>[1]
>["startJobRun"]

function makeRunRow() {
  return {
    id: "run-1",
    job_id: "job-1",
    started_at: new Date("2026-04-28T10:00:00.000Z"),
    finished_at: null,
    status: "running" as const,
    exit_code: null,
    output: null,
    error: null,
    scheduled_for: null,
    source: "manual" as const,
  }
}

function makeStartedRun() {
  // Never settles: the response must not wait for the run to finish.
  return { run: makeRunRow(), completion: new Promise<null>(() => {}) }
}

function makeApp(
  startJobRun: StartJobRun = mock(async () => makeStartedRun()),
  db = makeDb()
) {
  const app = new Hono()
  app.use("*", async (c, next) => {
    ;(c as { set: (key: string, value: unknown) => void }).set("user", fakeUser)
    await next()
  })
  app.route(
    "/orgs/:orgSlug/scheduled-jobs",
    createScheduledJobsRouter(db as never, {
      agent: { containerExec: mock() } as never,
      startJobRun,
    })
  )
  return { app, startJobRun }
}

beforeEach(() => {
  getScheduledJobMock.mockClear()
  createScheduledJobMock.mockClear()
  listJobsByOrgMock.mockClear()
  updateScheduledJobMock.mockClear()
  deleteScheduledJobMock.mockClear()
  listRecentJobRunsMock.mockClear()
  createScheduledJobRunMock.mockClear()
  updateScheduledJobRunMock.mockClear()
  listDueJobsMock.mockClear()
  listAppVolumesMock.mockClear()
})

describe("POST /orgs/:orgSlug/scheduled-jobs/:id/run", () => {
  it("starts the job and answers without waiting for it to finish", async () => {
    const { app, startJobRun } = makeApp()

    const res = await app.request("/orgs/acme/scheduled-jobs/job-1/run", {
      method: "POST",
    })

    expect(res.status).toBe(202)
    expect(getScheduledJobMock).toHaveBeenCalledWith(expect.anything(), "job-1")
    expect(startJobRun).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      "job-1",
      { allowDisabled: true, source: "manual" }
    )
    expect(await res.json()).toMatchObject({
      id: "run-1",
      job_id: "job-1",
      status: "running",
    })
  })

  it("returns 409 when the job is already running", async () => {
    const startJobRun = mock(async () => {
      throw new ScheduledJobAlreadyRunningError("job-1")
    })
    const { app } = makeApp(startJobRun)

    const res = await app.request("/orgs/acme/scheduled-jobs/job-1/run", {
      method: "POST",
    })

    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: "Job is already running" })
  })
})

describe("POST /orgs/:orgSlug/scheduled-jobs", () => {
  it("rejects users that are not accepted organization owners", async () => {
    const { app } = makeApp(
      mock(async () => makeStartedRun()),
      makeDb({ membershipRows: [] })
    )

    const res = await app.request("/orgs/acme/scheduled-jobs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Unsafe job",
        schedule_cron: "*/5 * * * *",
        kind: "container_run",
        image: "alpine:3.20",
        command: ["sh", "-c", "id"],
        enabled: true,
      }),
    })

    expect(res.status).toBe(403)
    expect(createScheduledJobMock).not.toHaveBeenCalled()
  })
})

describe("PATCH /orgs/:orgSlug/scheduled-jobs/:id", () => {
  const paused = {
    id: "job-1",
    org_id: "org-1",
    name: "Job",
    kind: "container_run",
    image: "alpine:3.20",
    command: ["true"],
    env: {},
    schedule_cron: "0 3 * * *",
    timezone: "Europe/Paris",
    enabled: false,
    next_run_at: new Date("2020-01-01T00:00:00.000Z"),
  }
  const patchJob = async (body: unknown) => {
    getScheduledJobMock.mockResolvedValueOnce(paused)
    const { app } = makeApp()
    const res = await app.request("/orgs/acme/scheduled-jobs/job-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
    expect(res.status).toBe(200)
    return (updateScheduledJobMock.mock.calls as unknown[][])[0]![2] as Record<
      string,
      unknown
    >
  }

  it("changes only the fields that were sent", async () => {
    const patch = await patchJob({ name: "Renamed" })
    expect(patch.name).toBe("Renamed")
    expect(patch).not.toHaveProperty("enabled")
    expect(patch).not.toHaveProperty("timeout_seconds")
  })

  it("replans a resumed job instead of running its overdue date", async () => {
    const patch = await patchJob({ enabled: true })
    expect((patch.next_run_at as Date).getTime()).toBeGreaterThan(Date.now())
  })
})

describe("GET /orgs/:orgSlug/scheduled-jobs/:id", () => {
  it("keeps exit code 0 in the recent runs", async () => {
    getScheduledJobMock.mockResolvedValueOnce({
      id: "job-1",
      org_id: "org-1",
      name: "Job",
      schedule_cron: "0 3 * * *",
      kind: "container_run",
      app_id: null,
      image: "alpine:3.20",
      command: ["true"],
      timeout_seconds: 300,
      timezone: "UTC",
      grace_seconds: 300,
      failure_threshold: 1,
      recovery_threshold: 1,
      incident_open: false,
      enabled: true,
      created_at: new Date(),
      updated_at: new Date(),
    } as never)
    listRecentJobRunsMock.mockResolvedValueOnce([
      { ...makeRunRow(), status: "succeeded", exit_code: 0 },
    ])
    const { app } = makeApp()
    const res = await app.request("/orgs/acme/scheduled-jobs/job-1")
    const body = (await res.json()) as { recentRuns: { exit_code: number }[] }
    expect(body.recentRuns[0]?.exit_code).toBe(0)
  })
})
