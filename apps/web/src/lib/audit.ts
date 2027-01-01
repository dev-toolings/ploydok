// SPDX-License-Identifier: AGPL-3.0-only
import { useInfiniteQuery, useQuery } from "@tanstack/react-query"
import {
  AuditEventResponseSchema,
  AuditListResponseSchema,
  AuditOutcomeSchema,
} from "@ploydok/shared"
import { ApiError, apiFetch, triggerRefresh } from "./api"
import { apiBaseUrl } from "./api/base"
import type {
  AuditEvent,
  AuditListResponse,
  AuditOutcome,
} from "@ploydok/shared"

export type AuditRangePreset = "24h" | "7d" | "30d" | "90d" | "all"

export const DEFAULT_AUDIT_RANGE: AuditRangePreset = "30d"
export const AUDIT_SYSTEM_ACTOR = "system"

const AUDIT_RANGE_PRESETS: ReadonlySet<string> = new Set([
  "24h",
  "7d",
  "30d",
  "90d",
  "all",
])

export interface AuditSearchParams {
  q?: string
  range?: AuditRangePreset
  actionPrefix?: string
  targetType?: string
  userId?: string
  outcome?: AuditOutcome
  eventId?: number
}

export type AuditFilterParams = Omit<AuditSearchParams, "eventId">

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function positiveInt(value: unknown): number | undefined {
  if (typeof value !== "number" && typeof value !== "string") return undefined
  const parsed = Number(value)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined
}

export function normalizeAuditSearch(
  search: Record<string, unknown>
): AuditSearchParams {
  const q = nonEmptyString(search.q)
  const rawRange = nonEmptyString(search.range)
  const range =
    rawRange && AUDIT_RANGE_PRESETS.has(rawRange)
      ? (rawRange as AuditRangePreset)
      : undefined
  const actionPrefix = nonEmptyString(search.actionPrefix)
  const targetType = nonEmptyString(search.targetType)
  const userId = nonEmptyString(search.userId)
  const rawOutcome = nonEmptyString(search.outcome)
  const parsedOutcome = rawOutcome
    ? AuditOutcomeSchema.safeParse(rawOutcome)
    : null
  const outcome = parsedOutcome?.success ? parsedOutcome.data : undefined
  const eventId = positiveInt(search.eventId)

  const normalized: AuditSearchParams = {}
  if (q) normalized.q = q
  if (range) normalized.range = range
  if (actionPrefix) normalized.actionPrefix = actionPrefix
  if (targetType) normalized.targetType = targetType
  if (userId) normalized.userId = userId
  if (outcome) normalized.outcome = outcome
  if (eventId !== undefined) normalized.eventId = eventId
  return normalized
}

const MS_PER_HOUR = 60 * 60 * 1000
const MS_PER_DAY = 24 * MS_PER_HOUR

export function computeRangeBounds(
  range: AuditRangePreset,
  now: Date = new Date()
): { from?: string; to?: string } {
  const nowMs = now.getTime()
  switch (range) {
    case "24h":
      return { from: new Date(nowMs - 24 * MS_PER_HOUR).toISOString() }
    case "7d":
      return { from: new Date(nowMs - 7 * MS_PER_DAY).toISOString() }
    case "30d":
      return { from: new Date(nowMs - 30 * MS_PER_DAY).toISOString() }
    case "90d":
      return { from: new Date(nowMs - 90 * MS_PER_DAY).toISOString() }
    case "all":
      return {}
  }
}

export function isRangeBeyondRetention(
  range: AuditRangePreset,
  retentionDays: number
): boolean {
  switch (range) {
    case "all":
      return true
    case "90d":
      return retentionDays < 90
    case "30d":
      return retentionDays < 30
    case "7d":
      return retentionDays < 7
    case "24h":
      return retentionDays < 1
  }
}

function buildFilterQueryParams(
  orgId: string,
  filters: AuditFilterParams
): URLSearchParams {
  const params = new URLSearchParams({ orgId })
  const range = filters.range ?? DEFAULT_AUDIT_RANGE
  const { from, to } = computeRangeBounds(range)

  if (filters.actionPrefix) params.set("actionPrefix", filters.actionPrefix)
  if (filters.targetType) params.set("targetType", filters.targetType)
  if (filters.userId) params.set("userId", filters.userId)
  if (filters.outcome) params.set("outcome", filters.outcome)
  if (filters.q) params.set("q", filters.q)
  if (from) params.set("from", from)
  if (to) params.set("to", to)

  return params
}

export function useInfiniteAuditEvents(
  orgId: string | undefined,
  filters: AuditFilterParams,
  options?: { limit?: number }
) {
  const limit = options?.limit ?? 50
  const effectiveRange = filters.range ?? DEFAULT_AUDIT_RANGE

  return useInfiniteQuery<AuditListResponse>({
    enabled: Boolean(orgId),
    queryKey: [
      "audit",
      orgId,
      {
        limit,
        range: effectiveRange,
        q: filters.q ?? null,
        actionPrefix: filters.actionPrefix ?? null,
        targetType: filters.targetType ?? null,
        userId: filters.userId ?? null,
        outcome: filters.outcome ?? null,
      },
    ],
    initialPageParam: undefined as number | undefined,
    queryFn: async ({ pageParam }) => {
      const params = buildFilterQueryParams(orgId as string, filters)
      params.set("limit", String(limit))
      if (typeof pageParam === "number") {
        params.set("cursor", String(pageParam))
      }

      return AuditListResponseSchema.parse(
        await apiFetch<unknown>(`/audit?${params.toString()}`)
      )
    },
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    placeholderData: (previousData, previousQuery) =>
      previousQuery?.queryKey[1] === orgId ? previousData : undefined,
    retry: false,
  })
}

export function useAuditEvent(
  orgId: string | undefined,
  eventId: number | undefined,
  enabled: boolean
) {
  return useQuery<AuditEvent>({
    enabled: Boolean(orgId && eventId !== undefined && enabled),
    queryKey: ["audit-event", orgId, eventId],
    queryFn: async () => {
      const params = new URLSearchParams({ orgId: orgId as string })
      const raw = await apiFetch<unknown>(
        `/audit/${eventId}?${params.toString()}`
      )
      return AuditEventResponseSchema.parse(raw).event
    },
    retry: false,
  })
}

function parseContentDispositionFilename(header: string | null): string | null {
  if (!header) return null
  const quoted = header.match(/filename="([^"]+)"/i)
  if (quoted?.[1]) return quoted[1]
  const unquoted = header.match(/filename=([^;\s]+)/i)
  if (unquoted?.[1]) return unquoted[1]
  return null
}

async function fetchWithAuthRetry(url: string): Promise<Response> {
  const res = await fetch(url, { credentials: "include" })
  if (res.status !== 401) return res
  const refreshed = await triggerRefresh()
  if (!refreshed.ok) return res
  return fetch(url, { credentials: "include" })
}

export async function exportAuditLog(
  orgId: string,
  filters: AuditFilterParams,
  format: "csv" | "json"
): Promise<{ truncated: boolean; rowCap: number }> {
  const params = buildFilterQueryParams(orgId, filters)
  params.set("format", format)

  const url = `${apiBaseUrl()}/audit/export?${params.toString()}`
  const res = await fetchWithAuthRetry(url)

  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as {
      error?: { code?: string; message?: string }
      message?: string
    } | null
    const message =
      body?.error?.message ||
      body?.message ||
      res.statusText ||
      `HTTP ${res.status}`
    throw new ApiError(
      res.status,
      body?.error?.code ?? "EXPORT_FAILED",
      message
    )
  }

  const truncated = res.headers.get("X-Audit-Truncated") === "true"
  const parsedCap = Number.parseInt(
    res.headers.get("X-Audit-Row-Cap") ?? "",
    10
  )
  const rowCap = Number.isFinite(parsedCap) && parsedCap > 0 ? parsedCap : 5000

  const dateStr = new Date().toISOString().slice(0, 10)
  const filename =
    parseContentDispositionFilename(res.headers.get("Content-Disposition")) ??
    `audit-log-${dateStr}.${format}`

  const blob = await res.blob()
  const objectUrl = URL.createObjectURL(blob)
  try {
    const anchor = document.createElement("a")
    anchor.href = objectUrl
    anchor.download = filename
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
  } finally {
    URL.revokeObjectURL(objectUrl)
  }

  return { truncated, rowCap }
}
