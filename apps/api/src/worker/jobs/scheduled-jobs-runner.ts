// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Scheduled cron: run user-defined scheduled jobs according to their schedule_cron.
 *
 * Ticker runs every 30 seconds. Each tick:
 * 1. Close runs left "running" by a stopped process
 * 2. SELECT due jobs (next_run_at <= now, enabled=true)
 * 3. Later than the grace period: record a missed run and wait for the next one
 * 4. Otherwise claim the job by marking it running and creating a run row
 * 5. Dispatch based on kind:
 *    - app_exec: call agent.containerExec on the app's runtime container
 *    - container_run: start an ephemeral container, exec the command, clean up
 * 6. Update the run record, the incident state and last_run_* on the job row,
 *    and notify the owner when an incident opens or closes
 */
import { and, eq } from "drizzle-orm"
import { apps, createRedis, projects, type Db } from "@ploydok/db"
import {
  createScheduledJobRun,
  getScheduledJob,
  listDueJobs,
  listStaleJobRuns,
  lockScheduledJob,
  purgeScheduledJobRuns,
  updateScheduledJob,
  updateScheduledJobRun,
} from "@ploydok/db/queries"
import { env } from "../../env"
import { childLogger } from "../../logger"
import { dispatch } from "../../notify/index"
import {
  latestOccurrence,
  nextIncidentState,
  nextOccurrences,
} from "../../services/cron-schedule"
import type { Agent as WrappedAgent } from "../../agent/wrapper"
import { ensureProjectNetwork } from "../../services/projects"
import { ephemeralContainerName, resolveRuntimeContainer } from "../../services/runtime-containers"

const log = childLogger("scheduled-jobs.cron")

let _interval: ReturnType<typeof setInterval> | null = null
let _isRunning = false
const _activeJobs = new Set<string>()
const MAX_CAPTURED_LOG_BYTES = 32 * 1024
const RUN_RETENTION_MS = 30 * 24 * 60 * 60 * 1000
const MAX_RUNS_PER_JOB = 1000
const PURGE_INTERVAL_MS = 60 * 60 * 1000
let _lastPurgeAt = 0

type RunnableJob = NonNullable<Awaited<ReturnType<typeof getScheduledJob>>>

export class ScheduledJobAlreadyRunningError extends Error {
  constructor(jobId: string) {
    super(`scheduled job ${jobId} is already running`)
    this.name = "ScheduledJobAlreadyRunningError"
  }
}

class ScheduledJobTimeoutError extends Error {
  constructor(jobId: string, timeoutMs: number) {
    super(`scheduled job ${jobId} timed out after ${timeoutMs}ms`)
    this.name = "ScheduledJobTimeoutError"
  }
}

function computeNextRunAt(
  job: RunnableJob,
  now: Date,
  source: "tick" | "manual"
): Date | null {
  if (source === "manual" && job.next_run_at && job.next_run_at > now) {
    return job.next_run_at
  }

  try {
    return nextOccurrences(job.schedule_cron, job.timezone, now, 1)[0] ?? null
  } catch (err) {
    log.warn(
      { err, jobId: job.id, cron: job.schedule_cron },
      "failed to compute next_run_at"
    )
    return job.next_run_at ?? null
  }
}

function normalizeEnv(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {}
  return Object.fromEntries(
    Object.entries(value).map(([key, val]) => [key, String(val)])
  )
}

function truncateLog(text: string): string | null {
  if (text.length === 0) return null
  return text.length > MAX_CAPTURED_LOG_BYTES
    ? text.slice(-MAX_CAPTURED_LOG_BYTES)
    : text
}

function appendLogTail(current: string, chunk: string): string {
  const combined = current + chunk
  return combined.length > MAX_CAPTURED_LOG_BYTES
    ? combined.slice(-MAX_CAPTURED_LOG_BYTES)
    : combined
}

function isConcurrentRunConstraint(err: unknown): boolean {
  if (!err || typeof err !== "object") return false
  const record = err as Record<string, unknown>
  return (
    record["code"] === "23505" &&
    (record["constraint"] === "scheduled_job_runs_one_running_per_job_idx" ||
      String(record["message"] ?? "").includes(
        "scheduled_job_runs_one_running_per_job_idx"
      ))
  )
}

async function execCommandInContainer(
  agent: WrappedAgent,
  opts: {
    jobId: string
    containerId: string
    command: string[]
    timeoutMs: number
  }
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const exec = agent.containerExec()
  let timedOut = false
  let exitCode: number | null = null
  let stdout = ""
  let stderr = ""

  const timeoutHandle = setTimeout(() => {
    timedOut = true
    exec.close()
  }, opts.timeoutMs)

  try {
    exec.send({
      start: {
        containerId: opts.containerId,
        // The strict agent accepts shell entrypoints only. Positional arguments
        // preserve the configured argv without evaluating its contents as shell code.
        cmd: ["sh", "-c", 'exec "$@"', "scheduled-job", ...opts.command],
        tty: false,
        cols: 220,
        rows: 50,
        user: "",
      },
    })

    for await (const frame of exec.events) {
      if (frame.stdout?.length) {
        stdout = appendLogTail(
          stdout,
          Buffer.from(frame.stdout).toString("utf-8")
        )
      }
      if (frame.stderr?.length) {
        stderr = appendLogTail(
          stderr,
          Buffer.from(frame.stderr).toString("utf-8")
        )
      }
      if (frame.exit !== undefined) {
        exitCode = frame.exit.code
        break
      }
    }
  } catch (err) {
    if (!timedOut) throw err
  } finally {
    clearTimeout(timeoutHandle)
    exec.close()
  }

  if (timedOut) {
    throw new ScheduledJobTimeoutError(opts.jobId, opts.timeoutMs)
  }
  if (exitCode === null) {
    throw new Error("container exec ended without exit code")
  }

  return { exitCode, stdout, stderr }
}

async function executeAppCommand(
  db: Db,
  agent: WrappedAgent,
  job: RunnableJob,
  timeoutMs: number
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  if (!job.app_id) {
    throw new Error("app_exec kind requires app_id")
  }
  if (!job.command || job.command.length === 0) {
    throw new Error("scheduled job command is required")
  }

  const appRows = await db
    .select({
      id: apps.id,
      container_id: apps.container_id,
    })
    .from(apps)
    .where(and(eq(apps.id, job.app_id), eq(apps.project_id, job.org_id)))
    .limit(1)

  const appRow = appRows[0]
  if (!appRow) {
    throw new Error(
      "scheduled job app target does not belong to the organization"
    )
  }

  const resolved =
    appRow.container_id != null
      ? { id: appRow.container_id }
      : await resolveRuntimeContainer(agent, {
          appId: appRow.id,
          preferredContainerRef: null,
        })

  const containerId = resolved?.id
  if (!containerId) {
    throw new Error("app container is not currently running")
  }

  return execCommandInContainer(agent, {
    jobId: job.id,
    containerId,
    command: job.command,
    timeoutMs,
  })
}

async function executeContainerCommand(
  db: Db,
  agent: WrappedAgent,
  job: RunnableJob,
  timeoutMs: number
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  if (!job.command || job.command.length === 0) {
    throw new Error("scheduled job command is required")
  }

  let image = job.image
  if (!image && job.app_id) {
    const appRows = await db
      .select({ image_ref: apps.image_ref })
      .from(apps)
      .where(and(eq(apps.id, job.app_id), eq(apps.project_id, job.org_id)))
      .limit(1)
    image = appRows[0]?.image_ref ?? null
  }
  if (!image) {
    throw new Error(
      "container_run kind requires image or app_id with image_ref"
    )
  }

  const projectRows = await db
    .select({ network_name: projects.network_name, owner_id: projects.owner_id })
    .from(projects)
    .where(eq(projects.id, job.org_id))
    .limit(1)
  const project = projectRows[0]
  if (!project) throw new Error(`Project not found: ${job.org_id}`)
  const networkName = project.network_name ?? await ensureProjectNetwork(db, job.org_id, agent)

  const created = await agent.containerCreate({
    name: ephemeralContainerName("scheduled-job", job.id),
    image,
    env: normalizeEnv(job.env),
    command: ["sleep", String(Math.ceil(timeoutMs / 1000) + 30)],
    networks: [networkName],
    network: networkName,
    volumes: [],
    ports: [],
    restartPolicy: "no",
    resourceLimits: {
      cpu: 0.5,
      memoryBytes: 256 * 1024 * 1024,
      pidsLimit: 100,
    },
    labels: {
      "ploydok.kind": "scheduled-job",
      // Standalone jobs use their own id as the workload id.
      "ploydok.app_id": job.app_id ?? job.id,
      "ploydok.owner_id": project.owner_id,
      "ploydok.org_id": job.org_id,
      "ploydok.scheduled_job_id": job.id,
    },
    user: "",
  })

  try {
    await agent.containerStart({ containerId: created.containerId })
    return await execCommandInContainer(agent, {
      jobId: job.id,
      containerId: created.containerId,
      command: job.command,
      timeoutMs,
    })
  } finally {
    try {
      await agent.containerStop({
        containerId: created.containerId,
        timeoutSeconds: 2,
      })
    } catch {
      // best-effort
    }
    try {
      await agent.containerRemove({
        containerId: created.containerId,
        force: true,
        removeVolumes: false,
      })
    } catch (err) {
      log.warn(
        { err, jobId: job.id, containerId: created.containerId },
        "failed to remove scheduled job container"
      )
    }
  }
}

async function claimScheduledJobRun(
  db: Db,
  jobId: string,
  opts: { allowDisabled?: boolean; source: "tick" | "manual" }
) {
  if (_activeJobs.has(jobId)) {
    throw new ScheduledJobAlreadyRunningError(jobId)
  }

  const startedAt = new Date()

  try {
    return await db.transaction(async (tx) => {
      const txDb = tx as unknown as Db
      const job = await getScheduledJob(txDb, jobId)
      if (!job) throw new Error("scheduled job not found")
      if (!job.enabled && !opts.allowDisabled) {
        throw new Error("scheduled job is disabled")
      }

      const nextRunAt = computeNextRunAt(job, startedAt, opts.source)
      const run = await createScheduledJobRun(txDb, {
        job_id: job.id,
        started_at: startedAt,
        finished_at: null,
        status: "running",
        exit_code: null,
        output: null,
        error: null,
        source: opts.source,
        scheduled_for:
          opts.source === "tick"
            ? latestOccurrence(job.schedule_cron, job.timezone, startedAt)
            : null,
      })

      await updateScheduledJob(txDb, job.id, {
        last_run_at: startedAt,
        last_run_status: "running",
        next_run_at: nextRunAt,
      })

      return { job, run }
    })
  } catch (err) {
    if (isConcurrentRunConstraint(err)) {
      throw new ScheduledJobAlreadyRunningError(jobId)
    }
    throw err
  }
}

type Outcome = {
  runId: string
  status: "succeeded" | "failed" | "timeout" | "missed"
  detail: string | null
}

/** Updates the streaks and tells the owner when an incident opens or closes. */
async function recordOutcome(
  tx: Db,
  jobId: string,
  outcome: Outcome,
  patch: Partial<RunnableJob>
): Promise<((db: Db) => Promise<void>) | null> {
  const job = await lockScheduledJob(tx, jobId)
  // Deleted while it ran: nothing left to update or report.
  if (!job) return null

  // A paused job keeps its history but no longer opens or closes incidents.
  const incident = job.enabled
    ? nextIncidentState(job, outcome.status !== "succeeded")
    : null
  await updateScheduledJob(tx, jobId, { ...patch, ...incident })
  if (!incident || incident.incident_open === job.incident_open) return null

  return (db) =>
    notifyIncident(
      db,
      job,
      incident.incident_open ? "cron.failed" : "cron.recovered",
      outcome
    )
}

async function notifyIncident(
  db: Db,
  job: RunnableJob,
  event: "cron.failed" | "cron.recovered",
  outcome: Outcome
): Promise<void> {
  const [project] = await db
    .select({ owner_id: projects.owner_id })
    .from(projects)
    .where(eq(projects.id, job.org_id))
    .limit(1)
  if (!project) return

  const redis = createRedis(env.REDIS_URL)
  try {
    await dispatch(
      db,
      redis,
      event,
      {
        // The web app links this notification to the cron page.
        appId: job.id,
        appName: job.name,
        // Notifications are deduplicated on this field: one per run.
        commitSha: outcome.runId,
        ...(event === "cron.failed" && outcome.detail
          ? { errorMessage: outcome.detail }
          : {}),
      },
      { userId: project.owner_id, projectId: job.org_id }
    )
  } finally {
    redis.disconnect()
  }
}

/** The run is already stored: a failed notification must not change it. */
async function sendAfterCommit(
  db: Db,
  jobId: string,
  notify: ((db: Db) => Promise<void>) | null
): Promise<void> {
  try {
    await notify?.(db)
  } catch (err) {
    log.warn({ err, jobId }, "cron notification dispatch failed")
  }
}

async function finishRun(
  db: Db,
  jobId: string,
  outcome: Outcome,
  runPatch: Parameters<typeof updateScheduledJobRun>[2]
) {
  const finishedAt = new Date()
  let notify: ((db: Db) => Promise<void>) | null = null
  const updatedRun = await db.transaction(async (tx) => {
    const txDb = tx as unknown as Db
    const updated = await updateScheduledJobRun(txDb, outcome.runId, {
      ...runPatch,
      status: outcome.status,
      finished_at: finishedAt,
    })
    notify = await recordOutcome(txDb, jobId, outcome, {
      last_run_at: finishedAt,
      last_run_status: outcome.status,
    })
    return updated
  })
  await sendAfterCommit(db, jobId, notify)
  return updatedRun
}

/** Claims the job, then runs it. `completion` settles when the run is stored. */
export async function startScheduledJobRun(
  db: Db,
  agent: WrappedAgent,
  jobId: string,
  opts: { allowDisabled?: boolean; source: "tick" | "manual" }
) {
  const { job, run } = await claimScheduledJobRun(db, jobId, opts)
  _activeJobs.add(jobId)
  const completion = executeClaimedRun(db, agent, job, run.id).finally(() =>
    _activeJobs.delete(jobId)
  )
  return { run, completion }
}

export async function runScheduledJobNow(
  db: Db,
  agent: WrappedAgent,
  jobId: string,
  opts: { allowDisabled?: boolean; source: "tick" | "manual" }
) {
  const { completion } = await startScheduledJobRun(db, agent, jobId, opts)
  return completion
}

async function executeClaimedRun(
  db: Db,
  agent: WrappedAgent,
  job: RunnableJob,
  runId: string
) {
  const timeoutMs = (job.timeout_seconds || 300) * 1000
  let status: "succeeded" | "failed" | "timeout" = "failed"
  let exitCode: number | null = null
  let stdout = ""
  let stderr = ""
  let detail: string | null = null

  try {
    const result =
      job.kind === "app_exec"
        ? await executeAppCommand(db, agent, job, timeoutMs)
        : await executeContainerCommand(db, agent, job, timeoutMs)
    exitCode = result.exitCode
    stdout = result.stdout
    stderr = result.stderr
    status = result.exitCode === 0 ? "succeeded" : "failed"
    // Captured logs can hold secrets: only the exit code leaves the run page.
    if (status === "failed") detail = `Exit code ${result.exitCode}`
  } catch (err) {
    status = err instanceof ScheduledJobTimeoutError ? "timeout" : "failed"
    stderr = err instanceof Error ? err.message : String(err)
    detail = stderr
  }

  return finishRun(
    db,
    job.id,
    { runId, status, detail },
    {
      exit_code: exitCode,
      output: truncateLog(stdout),
      error: truncateLog(stderr),
    }
  )
}

/** Runs still "running" after their timeout belong to a stopped process. */
async function closeStaleRuns(db: Db, now: Date): Promise<void> {
  for (const run of await listStaleJobRuns(db, now)) {
    if (_activeJobs.has(run.job_id)) continue
    const error = "Previous runner stopped before recording completion"
    await finishRun(
      db,
      run.job_id,
      { runId: run.id, status: "timeout", detail: error },
      { error }
    )
  }
}

/** Stores a missed run and moves the job to its next planned time. */
async function recordMissedRun(
  db: Db,
  jobId: string,
  now: Date
): Promise<void> {
  const overlapping = _activeJobs.has(jobId)
  const detail = overlapping
    ? "The previous run was still in progress"
    : "Ploydok could not start this run on time"
  let notify: ((db: Db) => Promise<void>) | null = null
  await db.transaction(async (tx) => {
    const txDb = tx as unknown as Db
    const job = await lockScheduledJob(txDb, jobId)
    // Edited, paused or already handled since the tick read it.
    if (!job?.enabled || !job.next_run_at || job.next_run_at > now) return
    const run = await createScheduledJobRun(txDb, {
      job_id: job.id,
      started_at: now,
      finished_at: now,
      status: "missed",
      error: detail,
      source: "tick",
      scheduled_for: job.next_run_at,
    })
    notify = await recordOutcome(
      txDb,
      job.id,
      { runId: run.id, status: "missed", detail },
      {
        next_run_at: computeNextRunAt(job, now, "tick"),
        ...(overlapping ? {} : { last_run_status: "missed" as const }),
      }
    )
  })
  await sendAfterCommit(db, jobId, notify)
}

export async function runScheduledJobsTick(
  db: Db,
  agent: WrappedAgent,
  now = new Date()
): Promise<{ queued: number; skipped: number }> {
  if (_isRunning) {
    log.debug("tick already running, skipping")
    return { queued: 0, skipped: 0 }
  }

  _isRunning = true

  try {
    await closeStaleRuns(db, now)

    let queued = 0
    let skipped = 0
    const dueJobs = await listDueJobs(db)

    for (const job of dueJobs) {
      try {
        const due = latestOccurrence(job.schedule_cron, job.timezone, now)
        if (now.getTime() - due.getTime() > job.grace_seconds * 1000) {
          skipped++
          await recordMissedRun(db, job.id, now)
          continue
        }
      } catch (err) {
        log.error({ err, jobId: job.id }, "scheduled job could not be planned")
        continue
      }

      log.info(
        { jobId: job.id, name: job.name, cron: job.schedule_cron },
        "job due — running"
      )
      queued++

      void runScheduledJobNow(db, agent, job.id, {
        source: "tick",
      }).catch((err) => {
        if (err instanceof ScheduledJobAlreadyRunningError) {
          log.debug(
            { jobId: job.id },
            "scheduled job already running, skipping"
          )
          return
        }
        log.error({ err, jobId: job.id }, "scheduled job execution failed")
      })
    }

    if (now.getTime() - _lastPurgeAt > PURGE_INTERVAL_MS) {
      _lastPurgeAt = now.getTime()
      await purgeScheduledJobRuns(
        db,
        new Date(now.getTime() - RUN_RETENTION_MS),
        MAX_RUNS_PER_JOB
      )
    }

    return { queued, skipped }
  } finally {
    _isRunning = false
  }
}

export function startScheduledJobsRunner(db: Db, agent: WrappedAgent): void {
  stopScheduledJobsRunner()

  async function tick() {
    try {
      const result = await runScheduledJobsTick(db, agent)
      if (result.queued > 0) {
        log.info(result, "scheduled-jobs cron tick")
      }
    } catch (err) {
      log.error({ err }, "scheduled-jobs cron tick error")
    }
  }

  void tick()
  _interval = setInterval(() => void tick(), 30 * 1000)

  log.info("scheduled-jobs cron started (30s interval)")
}

export function stopScheduledJobsRunner(): void {
  if (_interval !== null) {
    clearInterval(_interval)
    _interval = null
  }
}
