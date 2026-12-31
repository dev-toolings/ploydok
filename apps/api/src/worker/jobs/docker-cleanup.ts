// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq, gt, inArray, or, sql } from "drizzle-orm"
import { nanoid } from "nanoid"
import type { Queue } from "bullmq"
import { system_jobs } from "@ploydok/db"
import type { Db } from "@ploydok/db"
import { enqueueWithDbRow } from "../queue-enqueue"
import { diskUsagePct } from "../registry"
import { childLogger } from "../../logger"
import { logAgentDependentFailure } from "../../agent/availability"
import { notifyPlatform } from "../../notify/platform"

const log = childLogger("docker-cleanup")

const ONE_DAY_MS = 24 * 60 * 60 * 1000
const HOUR_UTC = 23
const MINUTE_UTC = 50
/** Below the 80% where new builds are refused, so space is freed before that. */
const PRESSURE_PCT = 75
const PRESSURE_CHECK_MS = 5 * 60_000
const PRESSURE_COOLDOWN_MS = 60 * 60_000
let timer: ReturnType<typeof setTimeout> | null = null
let interval: ReturnType<typeof setInterval> | null = null
let pressureInterval: ReturnType<typeof setInterval> | null = null
let ticking = false

export async function enqueueDockerCleanup(
  db: Db,
  queue: Queue,
  source: "api" | "cron:gc" | "system" = "cron:gc"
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

/**
 * A small disk can fill between two nightly runs. A pass skipped because of a
 * build does not count: the next check asks again.
 */
export async function cleanupUnderPressure(
  db: Db,
  queue: Queue,
  usagePct: () => Promise<number> = diskUsagePct
): Promise<string | null> {
  const pct = await usagePct()
  if (pct < PRESSURE_PCT) return null
  const [recent] = await db
    .select({ id: system_jobs.id })
    .from(system_jobs)
    .where(
      and(
        eq(system_jobs.kind, "gc.docker"),
        or(
          inArray(system_jobs.status, ["pending", "running"]),
          and(
            gt(system_jobs.finished_at, new Date(Date.now() - PRESSURE_COOLDOWN_MS)),
            or(
              eq(system_jobs.status, "failed"),
              sql`${system_jobs.result}->'docker'->>'status' = 'succeeded'`
            )
          )
        )
      )
    )
    .limit(1)
  if (recent) return null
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

function delayUntil2350Utc(now = new Date()): number {
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), HOUR_UTC, MINUTE_UTC))
  if (next <= now) next.setUTCDate(next.getUTCDate() + 1)
  return next.getTime() - now.getTime()
}

export function startDockerCleanupCron(opts: { db: Db; queue: Queue; now?: () => Date }): void {
  stopDockerCleanupCron()
  const tick = async () => {
    if (ticking) return
    ticking = true
    try {
      await enqueueDockerCleanup(opts.db, opts.queue)
    } finally {
      ticking = false
    }
  }
  timer = setTimeout(() => {
    void tick()
    interval = setInterval(() => void tick(), ONE_DAY_MS)
  }, delayUntil2350Utc(opts.now?.()))
  pressureInterval = setInterval(() => {
    cleanupUnderPressure(opts.db, opts.queue).catch((err) =>
      logAgentDependentFailure(log, err, {}, "disk pressure check failed")
    )
  }, PRESSURE_CHECK_MS)
}

export function isDockerCleanupScheduleEnabled(enabled: boolean): boolean {
  return enabled
}

export function stopDockerCleanupCron(): void {
  if (timer) clearTimeout(timer)
  if (interval) clearInterval(interval)
  if (pressureInterval) clearInterval(pressureInterval)
  timer = null
  interval = null
  pressureInterval = null
  ticking = false
}

export { delayUntil2350Utc }
