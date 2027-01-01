// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import {
  createFileRoute,
  useNavigate,
  useParams,
  useSearch,
} from "@tanstack/react-router"
import { RiRefreshLine } from "@remixicon/react"
import { Button } from "@workspace/ui/components/button"
import { useTranslation } from "react-i18next"
import { createPageHead } from "../../../../lib/page-metadata"
import { ShellPage, ShellPanel } from "../../../../components/layout/AppShell"
import { useCurrentOrganization } from "../../../../lib/organizations"
import { ApiError } from "../../../../lib/api"
import {
  DEFAULT_AUDIT_RANGE,
  normalizeAuditSearch,
  useAuditEvent,
  useInfiniteAuditEvents,
} from "../../../../lib/audit"
import { AuditFilterBar } from "../../../../components/audit/AuditFilterBar"
import { AuditEventList } from "../../../../components/audit/AuditEventList"
import { AuditEventDetailSheet } from "../../../../components/audit/AuditEventDetailSheet"
import { AuditExportMenu } from "../../../../components/audit/AuditExportMenu"
import type { AuditEvent } from "@ploydok/shared"
import type { AuditFilterParams, AuditSearchParams } from "../../../../lib/audit"

export const Route = createFileRoute("/_authed/orgs/$orgSlug/audit")({
  head: createPageHead("audit"),
  validateSearch: normalizeAuditSearch,
  component: AuditPage,
})

function AuditPage(): React.JSX.Element {
  const { t } = useTranslation("workspace")
  const { orgSlug } = useParams({ from: Route.id })
  const search = useSearch({ from: Route.id })
  const navigate = useNavigate()
  const organization = useCurrentOrganization()

  const filters: AuditFilterParams = React.useMemo(
    () => ({
      q: search.q,
      range: search.range,
      actionPrefix: search.actionPrefix,
      targetType: search.targetType,
      userId: search.userId,
      outcome: search.outcome,
    }),
    [
      search.q,
      search.range,
      search.actionPrefix,
      search.targetType,
      search.userId,
      search.outcome,
    ]
  )

  const query = useInfiniteAuditEvents(organization?.id, filters)

  const events = React.useMemo(
    () => query.data?.pages.flatMap((page) => page.events) ?? [],
    [query.data]
  )

  const firstPage = query.data?.pages[0]
  const totalCount = firstPage?.total ?? 0
  const retentionDays = firstPage?.retentionDays ?? 30
  const facets = firstPage?.facets

  const forbidden =
    query.isError &&
    query.error instanceof ApiError &&
    query.error.status === 403

  const hasActiveFilters = Boolean(
    filters.q ||
      filters.actionPrefix ||
      filters.targetType ||
      filters.userId ||
      filters.outcome ||
      (filters.range && filters.range !== DEFAULT_AUDIT_RANGE)
  )

  const updateSearch = React.useCallback(
    (changes: Partial<AuditSearchParams>) => {
      void navigate({
        to: ".",
        search: (prev) => normalizeAuditSearch({ ...prev, ...changes }),
        replace: true,
      })
    },
    [navigate]
  )

  const handleFilterChange = React.useCallback(
    (changes: Partial<AuditFilterParams>) => {
      updateSearch(changes)
    },
    [updateSearch]
  )

  const handleResetFilters = React.useCallback(() => {
    void navigate({
      to: ".",
      search: (prev) =>
        prev.eventId !== undefined ? { eventId: prev.eventId } : {},
      replace: true,
    })
  }, [navigate])

  const selectedEventFromList: AuditEvent | null = React.useMemo(() => {
    if (search.eventId === undefined) return null
    return events.find((item) => item.id === search.eventId) ?? null
  }, [events, search.eventId])

  const needsSingleEventFetch =
    search.eventId !== undefined &&
    !selectedEventFromList &&
    !query.isLoading &&
    !forbidden

  const singleEventQuery = useAuditEvent(
    organization?.id,
    search.eventId,
    needsSingleEventFetch
  )

  const selectedEvent = selectedEventFromList ?? singleEventQuery.data ?? null
  const isDetailLoading =
    search.eventId !== undefined &&
    !selectedEvent &&
    (!organization || query.isLoading || singleEventQuery.isLoading)
  const isDetailNotFound =
    search.eventId !== undefined &&
    !selectedEvent &&
    !isDetailLoading &&
    singleEventQuery.isError

  const handleSelectEvent = React.useCallback(
    (event: AuditEvent) => {
      updateSearch({ eventId: event.id })
    },
    [updateSearch]
  )

  const handleSheetOpenChange = React.useCallback(
    (open: boolean) => {
      if (!open) {
        updateSearch({ eventId: undefined })
      }
    },
    [updateSearch]
  )

  const handleFilterByActor = React.useCallback(
    (userId: string) => {
      updateSearch({ userId, eventId: undefined })
    },
    [updateSearch]
  )

  const handleFilterByTarget = React.useCallback(
    (targetType: string, targetId: string) => {
      updateSearch({ targetType, q: targetId, eventId: undefined })
    },
    [updateSearch]
  )

  return (
    <ShellPage
      title={t("audit.title")}
      eyebrow={organization?.name ?? t("eyebrow")}
      description={t("audit.description")}
      actions={
        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            loading={query.isFetching && !query.isFetchingNextPage}
            disabled={!organization || forbidden}
            onClick={() => void query.refetch()}
          >
            <RiRefreshLine className="size-4" />
            {t("common:refresh")}
          </Button>
          <AuditExportMenu
            orgId={organization?.id}
            filters={filters}
            disabled={!organization || forbidden}
            onExportComplete={() => void query.refetch()}
          />
        </div>
      }
    >
      <ShellPanel title={t("audit.events")} description={t("audit.eventsHint")}>
        <div className="space-y-4">
          {!forbidden ? (
            <AuditFilterBar
              filters={filters}
              facets={facets}
              shownCount={events.length}
              totalCount={totalCount}
              retentionDays={retentionDays}
              isLoading={!organization || query.isLoading}
              onChange={handleFilterChange}
              onReset={handleResetFilters}
            />
          ) : null}

          <AuditEventList
            orgSlug={orgSlug}
            events={events}
            selectedEventId={search.eventId}
            isLoading={!organization || query.isLoading}
            isError={query.isError}
            isFetchNextPageError={query.isFetchNextPageError}
            error={query.error}
            isRetrying={query.isFetching && !query.isFetchingNextPage}
            hasActiveFilters={hasActiveFilters}
            hasNextPage={Boolean(query.hasNextPage)}
            isFetchingNextPage={query.isFetchingNextPage}
            onSelectEvent={handleSelectEvent}
            onLoadMore={() => void query.fetchNextPage()}
            onRetry={() => void query.refetch()}
            onResetFilters={handleResetFilters}
          />
        </div>
      </ShellPanel>

      <AuditEventDetailSheet
        orgSlug={orgSlug}
        event={selectedEvent}
        eventId={search.eventId}
        isLoading={isDetailLoading}
        notFound={isDetailNotFound}
        open={search.eventId !== undefined && !forbidden}
        onOpenChange={handleSheetOpenChange}
        onFilterByActor={handleFilterByActor}
        onFilterByTarget={handleFilterByTarget}
      />
    </ShellPage>
  )
}
