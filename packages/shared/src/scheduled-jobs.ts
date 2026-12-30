// SPDX-License-Identifier: AGPL-3.0-only
import { z } from "zod"

export const ScheduledJobKindEnum = z.enum(["app_exec", "container_run"])

export const ScheduledJobRunStatusEnum = z.enum([
  "running",
  "succeeded",
  "failed",
  "timeout",
  "missed",
])

export const ScheduledJobRunSourceEnum = z.enum(["tick", "manual"])

export type ScheduledJobRunStatus = z.infer<typeof ScheduledJobRunStatusEnum>

const TimezoneSchema = z.string().refine((value) => {
  try {
    new Intl.DateTimeFormat("en", { timeZone: value })
    return true
  } catch {
    return false
  }
}, "Unknown time zone")

// Without defaults: `.partial()` would keep them and a PATCH that only renames
// a job would also re-enable it and reset its limits.
const ScheduledJobFieldsSchema = z.object({
  name: z.string().min(1).max(255),
  schedule_cron: z.string().min(1),
  kind: ScheduledJobKindEnum,
  app_id: z.string().optional(),
  image: z.string().optional(),
  command: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  timeout_seconds: z.number().int().positive().max(86_400),
  timezone: TimezoneSchema,
  grace_seconds: z.number().int().min(60).max(86_400),
  failure_threshold: z.number().int().min(1).max(100),
  recovery_threshold: z.number().int().min(1).max(100),
  enabled: z.boolean(),
})

export const ScheduledJobCreateSchema = ScheduledJobFieldsSchema.extend({
  timeout_seconds: ScheduledJobFieldsSchema.shape.timeout_seconds.default(300),
  timezone: TimezoneSchema.default("UTC"),
  grace_seconds: ScheduledJobFieldsSchema.shape.grace_seconds.default(300),
  failure_threshold: ScheduledJobFieldsSchema.shape.failure_threshold.default(1),
  recovery_threshold:
    ScheduledJobFieldsSchema.shape.recovery_threshold.default(1),
  enabled: z.boolean().default(true),
})

export type ScheduledJobCreateInput = z.infer<typeof ScheduledJobCreateSchema>

export const ScheduledJobUpdateSchema = ScheduledJobFieldsSchema.partial()

export type ScheduledJobUpdateInput = z.infer<typeof ScheduledJobUpdateSchema>

export const ScheduledJobSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  schedule_cron: z.string(),
  kind: ScheduledJobKindEnum,
  app_id: z.string().nullable(),
  image: z.string().nullable(),
  command: z.array(z.string()).nullable(),
  timeout_seconds: z.number(),
  timezone: z.string(),
  grace_seconds: z.number(),
  failure_threshold: z.number(),
  recovery_threshold: z.number(),
  incident_open: z.boolean(),
  enabled: z.boolean(),
  last_run_at: z.date().nullable(),
  last_run_status: ScheduledJobRunStatusEnum.nullable(),
  next_run_at: z.date().nullable(),
  created_at: z.date(),
  updated_at: z.date(),
})

export type ScheduledJobSummary = z.infer<typeof ScheduledJobSummarySchema>

export const ScheduledJobDetailSchema = ScheduledJobSummarySchema.extend({
  env: z.record(z.string(), z.string()),
})

export type ScheduledJobDetail = z.infer<typeof ScheduledJobDetailSchema>

export const ScheduledJobRunSchema = z.object({
  id: z.string(),
  job_id: z.string(),
  started_at: z.date(),
  finished_at: z.date().nullable(),
  status: ScheduledJobRunStatusEnum,
  exit_code: z.number().nullable(),
  output: z.string().nullable(),
  error: z.string().nullable(),
  scheduled_for: z.date().nullable(),
  source: ScheduledJobRunSourceEnum,
})

export type ScheduledJobRun = z.infer<typeof ScheduledJobRunSchema>

/** A run without its captured logs, light enough to list and poll. */
export const ScheduledJobRunSummarySchema = ScheduledJobRunSchema.omit({
  output: true,
  error: true,
})

export type ScheduledJobRunSummary = z.infer<
  typeof ScheduledJobRunSummarySchema
>

export const ScheduledJobStatsSchema = z.object({
  succeeded: z.number(),
  failed: z.number(),
  missed: z.number(),
  p50_seconds: z.number().nullable(),
  p95_seconds: z.number().nullable(),
})

export type ScheduledJobStats = z.infer<typeof ScheduledJobStatsSchema>

export const ScheduledJobListItemSchema = ScheduledJobSummarySchema.extend({
  recent_runs: z.array(ScheduledJobRunSummarySchema),
})

export type ScheduledJobListItem = z.infer<typeof ScheduledJobListItemSchema>

export const ListScheduledJobsResponseSchema = z.object({
  jobs: z.array(ScheduledJobListItemSchema),
})

export const ListScheduledJobRunsResponseSchema = z.object({
  runs: z.array(ScheduledJobRunSummarySchema),
  stats: ScheduledJobStatsSchema,
})

export type ListScheduledJobRunsResponse = z.infer<
  typeof ListScheduledJobRunsResponseSchema
>

export type ListScheduledJobsResponse = z.infer<
  typeof ListScheduledJobsResponseSchema
>

export const GetScheduledJobResponseSchema = z.object({
  job: ScheduledJobDetailSchema,
  recentRuns: z.array(ScheduledJobRunSchema),
})

export type GetScheduledJobResponse = z.infer<
  typeof GetScheduledJobResponseSchema
>
