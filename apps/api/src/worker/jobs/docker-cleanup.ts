// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq, gt, inArray, isNull, lt, lte, max, or, sql } from "drizzle-orm"
import { nanoid } from "nanoid"
import type { Queue } from "bullmq"
import { app_delete_jobs, system_jobs } from "@ploydok/db"
import type { Db } from "@ploydok/db"
import { enqueueWithDbRow } from "../queue-enqueue"
import { diskUsagePct } from "../registry"
import { childLogger } from "../../logger"
import { logAgentDependentFailure } from "../../agent/availability"
import { notifyPlatform } from "../../notify/platform"

const log = childLogger("docker-cleanup")

const HOUR_UTC = 23
const MINUTE_UTC = 50
const CHECK_MS = 5 * 60_000
/** Below the 80% where new builds are refused, so space is freed before that. */
const PRESSURE_PCT = 75
const COOLDOWN_MS = 60 * 60_000
/** A platform update restarts the API first, then finishes its rollout. */
const ROLLOUT_MS = 10 * 60_000
/** No pass lasts this long, so the process that ran it is gone. */
const ABANDONED_MS = 60 * 60_000
let timer: ReturnType<typeof setInterval> | null = null

async function enqueueDockerCleanup(
  db: Db,
  queue: Queue,
  source: "cron:gc" | "system"
): Promise<string> {
  const { row } = await enqueueWithDbRow({
    db,
    queue,
    jobName: "gc.docker.requested",
    insertRow: (tx) =>
      tx
        .insert(system_jobs)
        .values({ id: nanoid(), kind: "gc.docker", source, options: {} })
        .returning()
        .then((rows: (typeof system_jobs.$inferSelect)[]) => rows[0]!),
    buildPayload: (row) => ({ jobId: row.id }),
  })
  return row.id
}

/** Nothing else closes these rows, and an open one holds back every cleanup. */
async function closeAbandonedJobs(db: Db, now: Date): Promise<void> {
  const limit = new Date(now.getTime() - ABANDONED_MS)
  const closed = await db
    .update(system_jobs)
    .set({
      status: "cancelled",
      finished_at: now,
      error_message: "The cleanup did not finish: its process stopped",
    })
    .where(
      and(
        eq(system_jobs.kind, "gc.docker"),
        or(
          and(eq(system_jobs.status, "pending"), lt(system_jobs.queued_at, limit)),
          and(eq(system_jobs.status, "running"), lt(system_jobs.claimed_at, limit))
        )
      )
    )
    .returning({ id: system_jobs.id })
  if (closed.length) log.warn({ jobs: closed }, "abandoned Docker cleanups closed")
}

/**
 * True when no full pass has cleaned Docker since the last event that leaves
 * something to remove: an API start, an app deletion, or 23:50 UTC. A pass that
 * was skipped, cancelled or missed is therefore asked again at the next check.
 */
async function isCleanupOwed(db: Db, startedAt: Date, now: Date): Promise<boolean> {
  const settledAt = startedAt.getTime() + ROLLOUT_MS
  // Images of the version being replaced are still in use: wait in all cases.
  if (now.getTime() < settledAt) return false
  const [deletion] = await db
    .select({ at: max(app_delete_jobs.finished_at) })
    .from(app_delete_jobs)
    .where(
      and(eq(app_delete_jobs.status, "succeeded"), lte(app_delete_jobs.finished_at, now))
    )
  const owedSince = new Date(
    Math.max(settledAt, last2350Utc(now).getTime(), deletion?.at?.getTime() ?? 0)
  )
  const [cleaned] = await db
    .select({ id: system_jobs.id })
    .from(system_jobs)
    .where(
      and(
        eq(system_jobs.kind, "gc.docker"),
        // An abandoned pass is cancelled, even if it got past the Docker stage.
        inArray(system_jobs.status, ["succeeded", "failed"]),
        sql`${system_jobs.result}->'docker'->>'status' = 'succeeded'`,
        isNull(sql`${system_jobs.options}->'selection'`),
        // Started after the event: an earlier start may have missed it.
        gt(system_jobs.claimed_at, owedSince)
      )
    )
    .limit(1)
  return !cleaned
}

/** Requests at most one cleanup: under disk pressure, or when one is owed. */
export async function requestCleanupIfNeeded(
  db: Db,
  queue: Queue,
  opts: { startedAt: Date; now?: Date; usagePct?: () => Promise<number> }
): Promise<string | null> {
  const now = opts.now ?? new Date()
  // Also proves that the agent answers: without it a pass can only fail.
  const pct = await (opts.usagePct ?? diskUsagePct)()
  await closeAbandonedJobs(db, now)

  const recent = await db
    .select({ status: system_jobs.status })
    .from(system_jobs)
    .where(
      and(
        eq(system_jobs.kind, "gc.docker"),
        or(
          inArray(system_jobs.status, ["pending", "running"]),
          and(
            gt(system_jobs.finished_at, new Date(now.getTime() - COOLDOWN_MS)),
            or(
              eq(system_jobs.status, "failed"),
              and(
                eq(system_jobs.status, "succeeded"),
                sql`${system_jobs.result}->'docker'->>'status' = 'succeeded'`
              )
            )
          )
        )
      )
    )
  if (recent.some(({ status }) => status !== "succeeded")) return null

  // Cleaning again right after a success would not free more space.
  if (pct >= PRESSURE_PCT && recent.length === 0) {
    log.warn({ pct, threshold: PRESSURE_PCT }, "disk pressure, Docker cleanup requested")
    const jobId = await enqueueDockerCleanup(db, queue, "system")
    await notifyPlatform(
      db,
      "system.disk.pressure",
      `Host disk ${pct}% full: Docker cleanup started`,
      { pct }
    )
    return jobId
  }

  if (!(await isCleanupOwed(db, opts.startedAt, now))) return null
  return enqueueDockerCleanup(db, queue, "cron:gc")
}

export function last2350Utc(now: Date): Date {
  const last = new Date(now)
  last.setUTCHours(HOUR_UTC, MINUTE_UTC, 0, 0)
  if (last > now) last.setUTCDate(last.getUTCDate() - 1)
  return last
}

export function startDockerCleanupCron(opts: { db: Db; queue: Queue }): void {
  stopDockerCleanupCron()
  const startedAt = new Date()
  timer = setInterval(() => {
    requestCleanupIfNeeded(opts.db, opts.queue, { startedAt }).catch((err) =>
      logAgentDependentFailure(log, err, {}, "Docker cleanup check failed")
    )
  }, CHECK_MS)
}

export function isDockerCleanupScheduleEnabled(enabled: boolean): boolean {
  return enabled
}

export function stopDockerCleanupCron(): void {
  if (timer) clearInterval(timer)
  timer = null
}
