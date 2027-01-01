// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { Link } from "@tanstack/react-router"
import {
  RiExternalLinkLine,
  RiLockLine,
  RiRobot2Line,
  RiShieldLine,
} from "@remixicon/react"
import { Badge } from "@workspace/ui/components/badge"
import { Button } from "@workspace/ui/components/button"
import { Skeleton } from "@workspace/ui/components/skeleton"
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@workspace/ui/components/tooltip"
import { cn } from "@workspace/ui/lib/utils"
import { useTranslation } from "react-i18next"
import { ApiError } from "../../lib/api"
import {
  formatExactTimestamp,
  formatRelativeTime,
  getActorInitials,
  getAuditActionLabel,
  getAuditTargetTypeLabel,
  getAuditTargetUrl,
} from "./audit-format"
import type { AuditEvent, AuditOutcome } from "@ploydok/shared"

interface AuditEventListProps {
  orgSlug: string
  events: Array<AuditEvent>
  selectedEventId: number | undefined
  isLoading: boolean
  isError: boolean
  isFetchNextPageError?: boolean
  error: Error | null
  isRetrying: boolean
  hasActiveFilters: boolean
  hasNextPage: boolean
  isFetchingNextPage: boolean
  onSelectEvent: (event: AuditEvent) => void
  onLoadMore: () => void
  onRetry: () => void
  onResetFilters: () => void
}

function outcomeBadgeVariant(
  outcome: AuditOutcome
): "success" | "destructive" | "warning" {
  switch (outcome) {
    case "failed":
      return "destructive"
    case "denied":
      return "warning"
    default:
      return "success"
  }
}

function shortId(id: string): string {
  if (id.length <= 12) return id
  return `${id.slice(0, 8)}…`
}

export function AuditEventList({
  orgSlug,
  events,
  selectedEventId,
  isLoading,
  isError,
  isFetchNextPageError = false,
  error,
  isRetrying,
  hasActiveFilters,
  hasNextPage,
  isFetchingNextPage,
  onSelectEvent,
  onLoadMore,
  onRetry,
  onResetFilters,
}: AuditEventListProps): React.JSX.Element {
  const { t, i18n } = useTranslation("workspace")

  if (isLoading) {
    return <AuditEventListSkeleton />
  }

  if (isError && error && events.length === 0) {
    const forbidden = error instanceof ApiError && error.status === 403
    return (
      <div
        role="alert"
        className="rounded-xl border border-destructive/25 bg-destructive/5 px-4 py-5"
      >
        <div className="flex items-start gap-3">
          {forbidden ? (
            <RiLockLine className="mt-0.5 size-4 shrink-0 text-destructive" />
          ) : null}
          <div>
            <p className="text-sm font-medium text-destructive">
              {forbidden ? t("audit.ownerOnly") : t("audit.loadError")}
            </p>
            {forbidden ? null : (
              <Button
                variant="outline"
                size="sm"
                className="mt-3"
                onClick={onRetry}
                loading={isRetrying}
              >
                {t("common:retry")}
              </Button>
            )}
          </div>
        </div>
      </div>
    )
  }

  if (events.length === 0) {
    return (
      <div className="rounded-xl border border-dashed border-panel-border bg-panel-inset px-6 py-12 text-center">
        <p className="text-sm font-semibold text-foreground">
          {hasActiveFilters ? t("audit.emptyFiltered") : t("audit.empty")}
        </p>
        <p className="mt-2 text-sm leading-6 text-muted-foreground">
          {hasActiveFilters
            ? t("audit.emptyFilteredHint")
            : t("audit.emptyHint")}
        </p>
        {hasActiveFilters ? (
          <Button
            variant="outline"
            size="sm"
            className="mt-4"
            onClick={onResetFilters}
          >
            {t("audit.clearFilters")}
          </Button>
        ) : null}
      </div>
    )
  }

  return (
    <TooltipProvider delayDuration={200}>
      <div className="space-y-3">
        <div className="overflow-hidden rounded-xl border border-border">
          <div className="hidden grid-cols-[minmax(160px,1.2fr)_minmax(190px,1.5fr)_minmax(180px,1.3fr)_110px] gap-4 border-b border-border bg-panel-inset px-4 py-2 text-xs font-medium text-muted-foreground md:grid">
            <span>{t("audit.columns.actor")}</span>
            <span>{t("audit.columns.action")}</span>
            <span>{t("audit.columns.target")}</span>
            <span className="text-right">{t("audit.columns.time")}</span>
          </div>

          <ul className="divide-y divide-border">
            {events.map((event) => {
              const isSelected = selectedEventId === event.id
              const isSystem = event.actor === null && !event.user_id
              const actionLabel = getAuditActionLabel(event.action, t)
              const targetTypeLabel = getAuditTargetTypeLabel(
                event.target?.type ?? event.target_type,
                t
              )
              const targetUrl = getAuditTargetUrl(
                orgSlug,
                event.target,
                event.target_type,
                event.target_id
              )
              const targetDeleted = Boolean(event.target && !event.target.exists)
              const targetDisplayName = event.target?.name
              const relative = formatRelativeTime(event.created_at, t)
              const exact = formatExactTimestamp(
                event.created_at,
                i18n.language
              )

              return (
                <li
                  key={event.id}
                  onClick={(e) => {
                    if ((e.target as HTMLElement).closest("a, button")) return
                    onSelectEvent(event)
                  }}
                  className={cn(
                    "grid cursor-pointer grid-cols-1 gap-2 px-4 py-3 text-left transition-colors md:grid-cols-[minmax(160px,1.2fr)_minmax(190px,1.5fr)_minmax(180px,1.3fr)_110px] md:items-center md:gap-4",
                    isSelected
                      ? "bg-primary/5 ring-1 ring-inset ring-primary/30"
                      : "hover:bg-muted/40"
                  )}
                >
                  {/* 1. Actor */}
                  <div className="flex min-w-0 items-center gap-2.5">
                    {isSystem ? (
                      <div className="flex size-7 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground">
                        <RiRobot2Line className="size-3.5" />
                      </div>
                    ) : (
                      <div className="flex size-7 shrink-0 items-center justify-center rounded-full bg-primary/10 text-[11px] font-medium text-primary">
                        {getActorInitials(event.actor)}
                      </div>
                    )}
                    <div className="min-w-0">
                      {isSystem ? (
                        <Badge variant="secondary">
                          {t("audit.actors.system")}
                        </Badge>
                      ) : event.actor ? (
                        <>
                          <p className="truncate text-sm font-medium text-foreground">
                            {event.actor.name || event.actor.email}
                          </p>
                          {event.actor.name ? (
                            <p className="truncate text-xs text-muted-foreground">
                              {event.actor.email}
                            </p>
                          ) : null}
                        </>
                      ) : (
                        <p className="truncate font-mono text-xs text-muted-foreground">
                          {shortId(event.user_id ?? "")}
                        </p>
                      )}
                    </div>
                  </div>

                  {/* 2. Action & Outcome */}
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        aria-pressed={isSelected}
                        onClick={() => onSelectEvent(event)}
                        className="truncate rounded-sm text-left text-sm font-medium text-foreground transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        {actionLabel}
                      </button>
                      <Badge variant={outcomeBadgeVariant(event.outcome)}>
                        {t(`audit.outcomes.${event.outcome}`)}
                      </Badge>
                      {event.signed ? (
                        <RiShieldLine
                          className="size-3.5 shrink-0 text-muted-foreground"
                          aria-label={t("audit.integrity.signed")}
                        />
                      ) : null}
                    </div>
                    <p className="truncate font-mono text-xs text-muted-foreground">
                      {event.action}
                    </p>
                  </div>

                  {/* 3. Target */}
                  <div className="min-w-0 space-y-1">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <Badge variant="outline" className="shrink-0">
                        {targetTypeLabel}
                      </Badge>
                      {targetUrl ? (
                        <Link
                          to={targetUrl}
                          onClick={(e) => e.stopPropagation()}
                          className="inline-flex min-w-0 items-center gap-1 truncate text-sm font-medium text-foreground underline-offset-4 hover:text-primary hover:underline"
                        >
                          <span className="truncate">
                            {targetDisplayName ?? shortId(event.target_id)}
                          </span>
                          <RiExternalLinkLine className="size-3 shrink-0 text-muted-foreground" />
                        </Link>
                      ) : targetDeleted ? (
                        <span className="truncate text-xs italic text-muted-foreground">
                          {t("audit.deletedResource")}
                        </span>
                      ) : (
                        <span className="truncate text-sm text-foreground">
                          {targetDisplayName ?? shortId(event.target_id)}
                        </span>
                      )}
                    </div>
                    <p className="truncate font-mono text-xs text-muted-foreground">
                      {shortId(event.target_id)}
                    </p>
                  </div>

                  {/* 4. Timestamp */}
                  <div className="flex items-center md:justify-end">
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <span
                          onClick={(e) => e.stopPropagation()}
                          className="cursor-default text-xs text-muted-foreground tabular-nums"
                        >
                          {relative}
                        </span>
                      </TooltipTrigger>
                      <TooltipContent side="left" className="flex-col items-start gap-0.5">
                        <span className="font-medium">{exact.local}</span>
                        <span className="font-mono text-[11px] opacity-80">
                          {exact.utc}
                        </span>
                      </TooltipContent>
                    </Tooltip>
                  </div>
                </li>
              )
            })}
          </ul>
        </div>

        {isError ? (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-destructive/25 bg-destructive/5 px-4 py-3"
          >
            <p className="text-sm font-medium text-destructive">
              {isFetchNextPageError
                ? t("audit.loadMoreError")
                : t("audit.loadError")}
            </p>
            <Button
              variant="outline"
              size="sm"
              loading={isFetchNextPageError ? isFetchingNextPage : isRetrying}
              onClick={isFetchNextPageError ? onLoadMore : onRetry}
            >
              {t("common:retry")}
            </Button>
          </div>
        ) : null}

        {hasNextPage && !isFetchNextPageError ? (
          <Button
            variant="outline"
            className="w-full"
            loading={isFetchingNextPage}
            onClick={onLoadMore}
          >
            {t("audit.loadMore")}
          </Button>
        ) : null}
      </div>
    </TooltipProvider>
  )
}

function AuditEventListSkeleton(): React.JSX.Element {
  return (
    <div className="overflow-hidden rounded-xl border border-border">
      <div className="divide-y divide-border">
        {Array.from({ length: 6 }).map((_, index) => (
          <div
            key={index}
            className="grid grid-cols-1 gap-3 px-4 py-3 md:grid-cols-[minmax(160px,1.2fr)_minmax(190px,1.5fr)_minmax(180px,1.3fr)_110px] md:items-center md:gap-4"
          >
            <div className="flex items-center gap-2.5">
              <Skeleton className="size-7 rounded-full" />
              <div className="flex-1 space-y-1.5">
                <Skeleton className="h-3.5 w-28" />
                <Skeleton className="h-3 w-36" />
              </div>
            </div>
            <div className="space-y-1.5">
              <Skeleton className="h-3.5 w-36" />
              <Skeleton className="h-3 w-24" />
            </div>
            <div className="space-y-1.5">
              <Skeleton className="h-3.5 w-32" />
              <Skeleton className="h-3 w-20" />
            </div>
            <div className="flex md:justify-end">
              <Skeleton className="h-3 w-14" />
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}
