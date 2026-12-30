// SPDX-License-Identifier: AGPL-3.0-only
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { apiFetch } from "./api"
import type {
  ListScheduledJobRunsResponse,
  ScheduledJobCreateInput,
  ScheduledJobDetail,
  ScheduledJobListItem,
  ScheduledJobRun,
  ScheduledJobRunStatus,
  ScheduledJobSummary,
  ScheduledJobUpdateInput,
} from "@ploydok/shared"
import type { ApiError } from "./api"

const RUNNING_POLL_MS = 3_000
const IDLE_POLL_MS = 15_000

export type CronStatus =
  "paused" | "pending" | "healthy" | ScheduledJobRunStatus
export type CronHealth = "healthy" | "failing" | "pending" | "paused"

type JobState = Pick<
  ScheduledJobSummary,
  "enabled" | "incident_open" | "last_run_status"
>

/** What the badge shows: the state of the last run, unless the job is paused. */
export function cronStatus(job: JobState): CronStatus {
  if (job.last_run_status === "running") return "running"
  if (!job.enabled) return "paused"
  if (!job.last_run_status) return "pending"
  return job.last_run_status === "succeeded" ? "healthy" : job.last_run_status
}

/** The filter bucket. An open incident stays failing until it recovers. */
export function cronHealth(job: JobState): CronHealth {
  if (!job.enabled) return "paused"
  if (job.incident_open) return "failing"
  if (!job.last_run_status) return "pending"
  return job.last_run_status === "succeeded" ||
    job.last_run_status === "running"
    ? "healthy"
    : "failing"
}

export function runSeconds(run: {
  started_at: Date | string
  finished_at: Date | string | null
  status: ScheduledJobRunStatus
}): number | null {
  if (!run.finished_at || run.status === "missed") return null
  const ms =
    new Date(run.finished_at).getTime() - new Date(run.started_at).getTime()
  return Math.max(0, ms / 1000)
}

export function formatSeconds(seconds: number, locale: string): string {
  if (seconds < 60) {
    const value = new Intl.NumberFormat(locale, {
      maximumFractionDigits: seconds < 10 ? 1 : 0,
    }).format(seconds)
    return `${value} s`
  }
  const total = Math.round(seconds)
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  return hours > 0
    ? `${hours} h ${minutes} min`
    : `${minutes} min ${total % 60} s`
}

const basePath = (orgSlug: string) =>
  `/orgs/${encodeURIComponent(orgSlug)}/scheduled-jobs`
const jobPath = (orgSlug: string, jobId: string) =>
  `${basePath(orgSlug)}/${encodeURIComponent(jobId)}`

// Prefix of every cron query of the organization, for invalidation.
const cronsKey = (orgSlug: string) => ["organizations", orgSlug, "crons"]

export function useCrons(orgSlug: string) {
  return useQuery<Array<ScheduledJobListItem>, ApiError>({
    queryKey: [...cronsKey(orgSlug), "list"],
    queryFn: async () =>
      (await apiFetch<{ jobs: Array<ScheduledJobListItem> }>(basePath(orgSlug)))
        .jobs,
    refetchInterval: ({ state }) =>
      state.data?.some((job) => job.last_run_status === "running")
        ? RUNNING_POLL_MS
        : IDLE_POLL_MS,
  })
}

export function useCron(orgSlug: string, jobId: string) {
  return useQuery<ScheduledJobDetail, ApiError>({
    queryKey: [...cronsKey(orgSlug), jobId, "job"],
    queryFn: async () =>
      (
        await apiFetch<{ job: ScheduledJobDetail }>(
          `${jobPath(orgSlug, jobId)}?runs=0`
        )
      ).job,
    refetchInterval: ({ state }) =>
      state.data?.last_run_status === "running"
        ? RUNNING_POLL_MS
        : IDLE_POLL_MS,
  })
}

export function useCronRuns(orgSlug: string, jobId: string) {
  return useQuery<ListScheduledJobRunsResponse, ApiError>({
    queryKey: [...cronsKey(orgSlug), jobId, "runs"],
    queryFn: () =>
      apiFetch<ListScheduledJobRunsResponse>(
        `${jobPath(orgSlug, jobId)}/runs?limit=50`
      ),
    refetchInterval: ({ state }) =>
      state.data?.runs.some((run) => run.status === "running")
        ? RUNNING_POLL_MS
        : IDLE_POLL_MS,
  })
}

/** One run with its captured logs. The status is part of the key: the logs
 * only exist once the run is over. */
export function useCronRun(
  orgSlug: string,
  jobId: string,
  run: { id: string; status: ScheduledJobRunStatus },
  enabled: boolean
) {
  return useQuery<ScheduledJobRun, ApiError>({
    queryKey: [...cronsKey(orgSlug), jobId, "run", run.id, run.status],
    queryFn: () =>
      apiFetch<ScheduledJobRun>(
        `${jobPath(orgSlug, jobId)}/runs/${encodeURIComponent(run.id)}`
      ),
    enabled: enabled && run.status !== "running",
    staleTime: Infinity,
  })
}

export function useCronPreview(
  orgSlug: string,
  expression: string,
  timezone: string
) {
  const query = new URLSearchParams({ schedule_cron: expression, timezone })
  return useQuery<Array<string>, ApiError>({
    queryKey: [...cronsKey(orgSlug), "preview", expression, timezone],
    queryFn: async () =>
      (
        await apiFetch<{ next: Array<string> }>(
          `${basePath(orgSlug)}/preview?${query}`
        )
      ).next,
    enabled: expression !== "" && timezone !== "",
    retry: false,
  })
}

function useCronMutation<TInput, TResult>(
  orgSlug: string,
  mutationFn: (input: TInput) => Promise<TResult>
) {
  const queryClient = useQueryClient()
  return useMutation<TResult, ApiError, TInput>({
    mutationFn,
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: cronsKey(orgSlug) }),
  })
}

export function useCreateCron(orgSlug: string) {
  return useCronMutation(orgSlug, (input: ScheduledJobCreateInput) =>
    apiFetch<ScheduledJobSummary>(basePath(orgSlug), {
      method: "POST",
      body: input,
    })
  )
}

export function useUpdateCron(orgSlug: string, jobId: string) {
  return useCronMutation(orgSlug, (input: ScheduledJobUpdateInput) =>
    apiFetch<ScheduledJobSummary>(jobPath(orgSlug, jobId), {
      method: "PATCH",
      body: input,
    })
  )
}

export function useRunCron(orgSlug: string, jobId: string) {
  return useCronMutation(orgSlug, (_: void) =>
    apiFetch<ScheduledJobRun>(`${jobPath(orgSlug, jobId)}/run`, {
      method: "POST",
    })
  )
}

export function useDeleteCron(orgSlug: string, jobId: string) {
  const queryClient = useQueryClient()
  return useMutation<void, ApiError, void>({
    mutationFn: async () => {
      await apiFetch(jobPath(orgSlug, jobId), { method: "DELETE" })
    },
    // Only the list: refetching the deleted job would answer 404 on screen.
    onSuccess: () =>
      queryClient.invalidateQueries({
        queryKey: [...cronsKey(orgSlug), "list"],
      }),
  })
}
