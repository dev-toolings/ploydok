// SPDX-License-Identifier: AGPL-3.0-only
import { and, desc, eq, getTableColumns, inArray, lt, lte, sql } from "drizzle-orm"
import type { Db } from "../client"
import { scheduled_jobs, scheduled_job_runs } from "../schema"
import type {
  ScheduledJobRow,
  ScheduledJobInsert,
  ScheduledJobRunRow,
  ScheduledJobRunInsert,
} from "../schema"
import { nanoid } from "nanoid"

export async function createScheduledJob(
  db: Db,
  data: Omit<ScheduledJobInsert, "id" | "created_at" | "updated_at">
): Promise<ScheduledJobRow> {
  const [row] = await db
    .insert(scheduled_jobs)
    .values({
      ...data,
      id: nanoid(),
    })
    .returning()

  return row!
}

export async function getScheduledJob(
  db: Db,
  jobId: string
): Promise<ScheduledJobRow | null> {
  const [row] = await db
    .select()
    .from(scheduled_jobs)
    .where(eq(scheduled_jobs.id, jobId))

  return row ?? null
}

export async function listJobsByOrg(
  db: Db,
  orgId: string
): Promise<ScheduledJobRow[]> {
  return db
    .select()
    .from(scheduled_jobs)
    .where(eq(scheduled_jobs.org_id, orgId))
    .orderBy(scheduled_jobs.created_at)
}

export async function updateScheduledJob(
  db: Db,
  jobId: string,
  data: Partial<Omit<ScheduledJobRow, "id" | "created_at">>
): Promise<ScheduledJobRow | null> {
  const [row] = await db
    .update(scheduled_jobs)
    .set({
      ...data,
      updated_at: new Date(),
    })
    .where(eq(scheduled_jobs.id, jobId))
    .returning()

  return row ?? null
}

export async function deleteScheduledJob(db: Db, jobId: string): Promise<void> {
  await db.delete(scheduled_jobs).where(eq(scheduled_jobs.id, jobId))
}

export async function listDueJobs(db: Db): Promise<ScheduledJobRow[]> {
  return db
    .select()
    .from(scheduled_jobs)
    .where(
      and(
        eq(scheduled_jobs.enabled, true),
        lte(scheduled_jobs.next_run_at, new Date())
      )
    )
    .orderBy(scheduled_jobs.next_run_at)
}

export async function createScheduledJobRun(
  db: Db,
  data: Omit<ScheduledJobRunInsert, "id">
): Promise<ScheduledJobRunRow> {
  const [row] = await db
    .insert(scheduled_job_runs)
    .values({
      ...data,
      id: nanoid(),
    })
    .returning()

  return row!
}

export async function getScheduledJobRun(
  db: Db,
  runId: string
): Promise<ScheduledJobRunRow | null> {
  const [row] = await db
    .select()
    .from(scheduled_job_runs)
    .where(eq(scheduled_job_runs.id, runId))

  return row ?? null
}

export async function listRecentJobRuns(
  db: Db,
  jobId: string,
  limit: number = 20
): Promise<ScheduledJobRunRow[]> {
  return db
    .select()
    .from(scheduled_job_runs)
    .where(eq(scheduled_job_runs.job_id, jobId))
    .orderBy(desc(scheduled_job_runs.started_at))
    .limit(limit)
}

export async function updateScheduledJobRun(
  db: Db,
  runId: string,
  data: Partial<Omit<ScheduledJobRunRow, "id">>
): Promise<ScheduledJobRunRow | null> {
  const [row] = await db
    .update(scheduled_job_runs)
    .set(data)
    .where(eq(scheduled_job_runs.id, runId))
    .returning()

  return row ?? null
}

export type ScheduledJobRunSummaryRow = Omit<
  ScheduledJobRunRow,
  "output" | "error"
>

const { output: _output, error: _error, ...runSummaryColumns } =
  getTableColumns(scheduled_job_runs)

/** Newest first, without the captured logs. */
export async function listJobRunSummaries(
  db: Db,
  jobId: string,
  limit: number
): Promise<ScheduledJobRunSummaryRow[]> {
  return db
    .select(runSummaryColumns)
    .from(scheduled_job_runs)
    .where(eq(scheduled_job_runs.job_id, jobId))
    .orderBy(desc(scheduled_job_runs.started_at))
    .limit(limit)
}

/** The last `perJob` runs of each job, newest first, without the logs. */
export async function listRecentRunsByJob(
  db: Db,
  jobIds: string[],
  perJob: number
): Promise<Map<string, ScheduledJobRunSummaryRow[]>> {
  const byJob = new Map<string, ScheduledJobRunSummaryRow[]>()
  if (jobIds.length === 0) return byJob
  const ranked = db
    .select({
      id: scheduled_job_runs.id,
      rank: sql<number>`row_number() over (partition by ${scheduled_job_runs.job_id} order by ${scheduled_job_runs.started_at} desc)`.as(
        "rank"
      ),
    })
    .from(scheduled_job_runs)
    .where(inArray(scheduled_job_runs.job_id, jobIds))
    .as("ranked")
  const rows = await db
    .select(runSummaryColumns)
    .from(scheduled_job_runs)
    .innerJoin(ranked, eq(ranked.id, scheduled_job_runs.id))
    .where(lte(ranked.rank, perJob))
    .orderBy(desc(scheduled_job_runs.started_at))
  for (const row of rows) {
    const runs = byJob.get(row.job_id)
    if (runs) runs.push(row)
    else byJob.set(row.job_id, [row])
  }
  return byJob
}

export interface ScheduledJobStatsRow {
  succeeded: number
  failed: number
  missed: number
  p50_seconds: number | null
  p95_seconds: number | null
}

/** Totals over the stored history. Durations only count completed runs. */
export async function getScheduledJobStats(
  db: Db,
  jobId: string
): Promise<ScheduledJobStatsRow> {
  const status = scheduled_job_runs.status
  const seconds = sql`extract(epoch from ${scheduled_job_runs.finished_at} - ${scheduled_job_runs.started_at})`
  const completed = sql`${status} in ('succeeded', 'failed')`
  const [row] = await db
    .select({
      succeeded: sql<number>`count(*) filter (where ${status} = 'succeeded')`.mapWith(Number),
      failed: sql<number>`count(*) filter (where ${status} in ('failed', 'timeout'))`.mapWith(Number),
      missed: sql<number>`count(*) filter (where ${status} = 'missed')`.mapWith(Number),
      p50_seconds: sql<number | null>`(percentile_cont(0.5) within group (order by ${seconds}) filter (where ${completed}))::float8`,
      p95_seconds: sql<number | null>`(percentile_cont(0.95) within group (order by ${seconds}) filter (where ${completed}))::float8`,
    })
    .from(scheduled_job_runs)
    .where(eq(scheduled_job_runs.job_id, jobId))
  return row!
}

/** Running rows whose process died: older than the job timeout plus a minute. */
export async function listStaleJobRuns(
  db: Db,
  now: Date
): Promise<Array<{ id: string; job_id: string }>> {
  return db
    .select({ id: scheduled_job_runs.id, job_id: scheduled_job_runs.job_id })
    .from(scheduled_job_runs)
    .innerJoin(scheduled_jobs, eq(scheduled_jobs.id, scheduled_job_runs.job_id))
    .where(
      and(
        eq(scheduled_job_runs.status, "running"),
        sql`${scheduled_job_runs.started_at} < ${now.toISOString()}::timestamptz - make_interval(secs => ${scheduled_jobs.timeout_seconds} + 60)`
      )
    )
}

/** Drops finished runs older than `before`, and all but the last `keep` per job. */
export async function purgeScheduledJobRuns(
  db: Db,
  before: Date,
  keep: number
): Promise<number> {
  const ranked = db
    .select({
      id: scheduled_job_runs.id,
      rank: sql<number>`row_number() over (partition by ${scheduled_job_runs.job_id} order by ${scheduled_job_runs.started_at} desc)`.as(
        "rank"
      ),
    })
    .from(scheduled_job_runs)
    .as("ranked")
  const deleted = await db
    .delete(scheduled_job_runs)
    .where(
      and(
        sql`${scheduled_job_runs.status} <> 'running'`,
        sql`(${lt(scheduled_job_runs.started_at, before)} or ${scheduled_job_runs.id} in ${db
          .select({ id: ranked.id })
          .from(ranked)
          .where(sql`${ranked.rank} > ${keep}`)})`
      )
    )
    .returning({ id: scheduled_job_runs.id })
  return deleted.length
}

/** Locks the job so concurrent outcomes update its streaks one at a time. */
export async function lockScheduledJob(
  db: Db,
  jobId: string
): Promise<ScheduledJobRow | null> {
  const [row] = await db
    .select()
    .from(scheduled_jobs)
    .where(eq(scheduled_jobs.id, jobId))
    .for("update")
  return row ?? null
}
