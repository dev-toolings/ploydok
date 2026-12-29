// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import {
  focusManager,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query"
import { toast } from "sonner"
import { apiFetch, invalidateGetCache } from "./api"
import { useEventsConnected, useEventsSubscription } from "./events-provider"
import { notifyMutationError } from "./second-factor-toast"
import i18n from "./i18n"
import type { ApiError } from "./api"
import type {
  BuildStatus,
  OrganizationDeployment,
  OrganizationDeploymentApp,
  OrganizationDeploymentsResponse,
} from "@ploydok/shared"

export type WorkspaceDeploymentApplication = OrganizationDeploymentApp
export type WorkspaceDeployment = OrganizationDeployment

export interface WorkspaceDeploymentFilters {
  page: number
  pageSize: number
  appId?: string
  status?: BuildStatus
  source?: string
  q?: string
  from?: string
  to?: string
}

export type WorkspaceDeploymentsPagination =
  OrganizationDeploymentsResponse["pagination"]
export type WorkspaceDeploymentsSummary =
  OrganizationDeploymentsResponse["summary"]

export type WorkspaceDeploymentsResponse = OrganizationDeploymentsResponse

const BUILD_STATUSES: ReadonlySet<string> = new Set([
  "pending",
  "running",
  "succeeded",
  "succeeded_with_warning",
  "failed",
  "cancelled",
])

const DEPLOYMENT_SOURCES: ReadonlySet<string> = new Set([
  "api",
  "webhook:github",
  "webhook:gitlab",
  "cron:gc",
  "cron:cleanup",
  "auto:push",
  "auto:tag",
  "system",
])

export const DEFAULT_WORKSPACE_DEPLOYMENT_FILTERS: WorkspaceDeploymentFilters =
  {
    page: 1,
    pageSize: 20,
  }

function positiveInteger(value: unknown, fallback: number): number {
  if (typeof value !== "number" && typeof value !== "string") return fallback
  const parsed = Number(value)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback
}

function validDate(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined
  if (!/^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(value)) return undefined
  if (value.includes("T") && !/(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
    return undefined
  }
  return Number.isNaN(Date.parse(value)) ? undefined : value
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function boundedQuery(value: unknown): string | undefined {
  const normalized = nonEmptyString(value)
  return normalized ? normalized.slice(0, 250) : undefined
}

export function normalizeWorkspaceDeploymentFilters(
  search: Record<string, unknown>
): WorkspaceDeploymentFilters {
  const status = nonEmptyString(search["status"])
  const from = validDate(search["from"])
  const to = validDate(search["to"])
  const fromTime = from ? Date.parse(from) : undefined
  const toTime = to ? Date.parse(to) : undefined
  const rangeIsReversed =
    fromTime !== undefined &&
    toTime !== undefined &&
    Number.isFinite(fromTime) &&
    Number.isFinite(toTime) &&
    fromTime > toTime
  return {
    page: positiveInteger(search["page"], 1),
    pageSize: Math.min(100, positiveInteger(search["pageSize"], 20)),
    appId: nonEmptyString(search["appId"]),
    status: BUILD_STATUSES.has(status ?? "")
      ? (status as BuildStatus)
      : undefined,
    source: DEPLOYMENT_SOURCES.has(nonEmptyString(search["source"]) ?? "")
      ? nonEmptyString(search["source"])
      : undefined,
    q: boundedQuery(search["q"]),
    from: rangeIsReversed ? to : from,
    to: rangeIsReversed ? from : to,
  }
}

export function workspaceDeploymentsQueryKey(
  orgSlug: string,
  filters: WorkspaceDeploymentFilters
): readonly [
  "organizations",
  string,
  "deployments",
  WorkspaceDeploymentFilters,
] {
  return ["organizations", orgSlug, "deployments", filters]
}

export function workspaceDeploymentsPath(
  orgSlug: string,
  filters: WorkspaceDeploymentFilters,
  projectId?: string,
  environmentId?: string | null
): string {
  const params = new URLSearchParams({
    page: String(filters.page),
    pageSize: String(filters.pageSize),
  })
  for (const [key, value] of Object.entries(filters)) {
    if (key === "page" || key === "pageSize" || value === undefined) continue
    const normalizedValue =
      key === "from" || key === "to"
        ? normalizeDateForApi(String(value), key === "to")
        : String(value)
    params.set(key, normalizedValue)
  }
  if (projectId && environmentId !== undefined) {
    params.set("environmentId", environmentId ?? "production")
  }
  const scope = projectId ? `/application-projects/${encodeURIComponent(projectId)}` : ""
  return `/organizations/${encodeURIComponent(orgSlug)}${scope}/deployments?${params}`
}

function normalizeDateForApi(value: string, endOfDay: boolean): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return value
  return `${value}T${endOfDay ? "23:59:59.999" : "00:00:00.000"}Z`
}

function hasActiveDeployments(data?: WorkspaceDeploymentsResponse): boolean {
  return Boolean(
    data?.summary.pending ||
    data?.summary.running ||
    data?.deployments.some(
      (deployment) =>
        deployment.status === "pending" || deployment.status === "running"
    )
  )
}

function invalidateWorkspaceDeploymentCaches(
  queryClient: ReturnType<typeof useQueryClient>,
  orgSlug: string,
  appId: string
): void {
  invalidateGetCache()
  void queryClient.invalidateQueries({
    queryKey: ["organizations", orgSlug, "deployments"],
  })
  void queryClient.invalidateQueries({ queryKey: ["apps", appId] })
  void queryClient.invalidateQueries({ queryKey: ["apps", appId, "builds"] })
}

export function useWorkspaceDeployments(
  orgSlug: string,
  filters: WorkspaceDeploymentFilters,
  organizationAppIds?: ReadonlyArray<string>,
  projectId?: string,
  environmentId?: string | null
) {
  const baseKey = workspaceDeploymentsQueryKey(orgSlug, filters)
  const queryKey = projectId ? [...baseKey, projectId, environmentId] : baseKey
  const path = workspaceDeploymentsPath(orgSlug, filters, projectId, environmentId)
  const connected = useEventsConnected()
  const wasConnected = React.useRef(connected)
  const organizationApps = React.useMemo(
    () => (organizationAppIds ? new Set(organizationAppIds) : null),
    [organizationAppIds]
  )

  const result = useQuery<WorkspaceDeploymentsResponse, ApiError>({
    queryKey,
    queryFn: () => apiFetch<WorkspaceDeploymentsResponse>(path),
    enabled: Boolean(orgSlug),
    staleTime: 0,
    placeholderData: (previous, previousQuery) =>
      !projectId && previousQuery?.queryKey[1] === orgSlug
        ? previous
        : undefined,
    refetchOnWindowFocus: "always",
    refetchOnReconnect: "always",
    // Browser timers may be throttled. Keep checking known active jobs even
    // in a hidden tab, then reconcile immediately on focus or SSE reconnect.
    refetchIntervalInBackground: true,
    refetchInterval: (query) => {
      if (hasActiveDeployments(query.state.data)) return 3_000
      return focusManager.isFocused() ? 30_000 : false
    },
  })
  const { refetch } = result
  const refresh = React.useCallback(() => {
    if (!orgSlug) return
    invalidateGetCache(path)
    void refetch()
  }, [orgSlug, path, refetch])

  React.useEffect(() => {
    if (connected && !wasConnected.current) refresh()
    wasConnected.current = connected
  }, [connected, refresh])

  const refreshFromEvent = React.useCallback(
    (event: { appId?: string }) => {
      if (
        organizationApps &&
        (!event.appId || !organizationApps.has(event.appId))
      ) {
        return
      }
      refresh()
    },
    [organizationApps, refresh]
  )

  useEventsSubscription("build.started", refreshFromEvent)
  useEventsSubscription("build.succeeded", refreshFromEvent)
  useEventsSubscription("build.failed", refreshFromEvent)
  useEventsSubscription("build.cancelled", refreshFromEvent)

  return result
}

export function useWorkspaceDeploymentActions(orgSlug: string) {
  const queryClient = useQueryClient()
  const invalidate = React.useCallback(
    (appId: string) =>
      invalidateWorkspaceDeploymentCaches(queryClient, orgSlug, appId),
    [orgSlug, queryClient]
  )

  const cancel = useMutation<
    { ok: boolean },
    ApiError,
    { appId: string; buildId: string }
  >({
    mutationFn: ({ appId, buildId }) =>
      apiFetch<{ ok: boolean }>(`/apps/${appId}/builds/${buildId}/cancel`, {
        method: "POST",
      }),
    onSuccess: (_result, { appId }) => {
      toast.success(i18n.t("workspace:deployments.cancelledToast"))
      invalidate(appId)
    },
    onError: (error) =>
      notifyMutationError(error, i18n.t("workspace:deployments.cancelFailed")),
  })

  const rollback = useMutation<
    { ok: boolean },
    ApiError,
    { appId: string; buildId: string }
  >({
    mutationFn: ({ appId, buildId }) =>
      apiFetch<{ ok: boolean }>(`/apps/${appId}/rollback`, {
        method: "POST",
        body: { buildId },
      }),
    onSuccess: (_result, { appId }) => {
      toast.success(i18n.t("workspace:deployments.rollbackStarted"))
      invalidate(appId)
    },
    onError: (error) =>
      notifyMutationError(error, i18n.t("workspace:deployments.rollbackFailed")),
  })

  return { cancel, rollback }
}
