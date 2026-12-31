// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { Link, createFileRoute } from "@tanstack/react-router"
import { useInfiniteQuery } from "@tanstack/react-query"
import {
  RiCheckDoubleLine,
  RiErrorWarningLine,
  RiNotification3Line,
  RiSettings3Line,
} from "@remixicon/react"
import { Badge } from "@workspace/ui/components/badge"
import { Button } from "@workspace/ui/components/button"
import { Tabs, TabsList, TabsTrigger } from "@workspace/ui/components/tabs"
import { useTranslation } from "react-i18next"
import { createPageHead } from "../../lib/page-metadata"
import { ShellPage } from "../../components/layout/AppShell"
import { NotificationRow } from "../../components/notifications/NotificationRow"
import { resolveNotificationHref } from "../../lib/notification-destinations"
import {
  fetchNotificationHistory,
  isUnread,
  useNotifications,
} from "../../lib/notifications"
import { useCurrentOrganizationSlug } from "../../lib/organizations"

export const Route = createFileRoute("/_authed/notifications")({
  validateSearch: (search: Record<string, unknown>): { view?: "all" } =>
    search.view === "all" ? { view: "all" } : {},
  head: createPageHead("notificationHistory"),
  component: NotificationHistoryPage,
})

const PAGE_SIZE = 50
const PANEL = "overflow-hidden rounded-2xl bg-panel"

function NotificationHistoryPage(): React.JSX.Element {
  const { t } = useTranslation("settings")
  const orgSlug = useCurrentOrganizationSlug()
  const { view = "inbox" } = Route.useSearch()
  const navigate = Route.useNavigate()
  const { state, markAllRead, markReadFailed } = useNotifications()
  const history = useInfiniteQuery({
    queryKey: ["notifications", "history", view],
    queryFn: ({ pageParam }) =>
      fetchNotificationHistory(PAGE_SIZE, pageParam, view),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextBefore,
  })
  const stored = history.data?.pages.flatMap((page) => page.items) ?? []
  // Messages received since the list was loaded, so it matches the bell.
  const newest = stored[0]?.t ?? 0
  const items = [...state.items.filter((item) => item.t > newest), ...stored]
  // The bell holds the latest messages only, this list can hold more of them.
  const unread = Math.max(
    ...[items, state.items].map(
      (list) => list.filter((item) => isUnread(item, state)).length
    )
  )

  return (
    <ShellPage
      title={t("notifications.inApp.historyTitle")}
      description={t("notifications.inApp.historyDescription")}
      actions={
        <Button asChild variant="outline">
          <Link to="/settings/notifications">
            <RiSettings3Line />
            {t("notifications.inApp.channels")}
          </Link>
        </Button>
      }
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Tabs
          value={view}
          onValueChange={(value) =>
            void navigate({ search: value === "all" ? { view: "all" } : {} })
          }
        >
          <TabsList aria-label={t("notifications.inApp.historyTitle")}>
            <TabsTrigger value="inbox">
              {t("workspace:dashboard.inbox.title")}
            </TabsTrigger>
            <TabsTrigger value="all">
              {t("notifications.inApp.allActivity")}
            </TabsTrigger>
          </TabsList>
        </Tabs>
        {unread > 0 ? (
          <div className="flex items-center gap-2">
            <Badge variant="destructive" className="tabular-nums">
              {t("workspace:dashboard.inbox.unread", { count: unread })}
            </Badge>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={markAllRead}
            >
              <RiCheckDoubleLine aria-hidden="true" className="size-4" />
              {t("workspace:dashboard.inbox.markAllRead")}
            </Button>
          </div>
        ) : null}
      </div>

      {markReadFailed ? (
        <p role="alert" className="text-sm text-destructive">
          {t("workspace:dashboard.inbox.readFailed")}
        </p>
      ) : null}

      {history.isPending ? (
        <div aria-busy="true" className={PANEL}>
          {Array.from({ length: 6 }).map((_, i) => (
            <div key={i} className="flex items-start gap-2 px-3 py-2">
              <div className="mt-0.5 size-4 skeleton-surface rounded-full" />
              <div className="flex-1 space-y-1.5">
                <div className="h-4 w-2/3 max-w-md skeleton-surface rounded" />
                <div className="h-3 w-24 skeleton-surface rounded" />
              </div>
            </div>
          ))}
        </div>
      ) : history.isError ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive"
        >
          <p className="flex min-w-0 items-start gap-2">
            <RiErrorWarningLine
              aria-hidden="true"
              className="mt-0.5 size-4 shrink-0"
            />
            <span className="break-words">
              {t("notifications.inApp.loadFailed", {
                message: history.error.message,
              })}
            </span>
          </p>
          <Button
            type="button"
            variant="outline"
            onClick={() => void history.refetch()}
            loading={history.isRefetching}
          >
            {t("common:retry")}
          </Button>
        </div>
      ) : items.length === 0 && !history.hasNextPage ? (
        <div
          className={`${PANEL} flex flex-col items-center gap-3 px-6 py-16 text-center`}
        >
          <div className="flex size-12 items-center justify-center rounded-[10px] bg-panel-inset text-muted-foreground shadow-[0_1px_1px_0_#0000000d] dark:shadow-[0_1px_1px_0_#00000024]">
            <RiNotification3Line className="size-6" />
          </div>
          <div className="space-y-1">
            <p className="text-sm font-medium text-foreground">
              {t("notifications.inApp.empty")}
            </p>
            <p className="max-w-sm text-[13px] leading-[18px] font-medium text-muted-foreground">
              {t("notifications.inApp.emptyHint")}
            </p>
          </div>
        </div>
      ) : (
        <>
          <ul className={`${PANEL} divide-y divide-border/60`}>
            {items.map((item) => (
              <li key={item.id}>
                <NotificationRow
                  item={item}
                  href={resolveNotificationHref(item, orgSlug)}
                  unread={isUnread(item, state)}
                  showDate
                />
              </li>
            ))}
          </ul>
          {history.hasNextPage ? (
            <div className="flex justify-center">
              <Button
                type="button"
                variant="outline"
                onClick={() => void history.fetchNextPage()}
                loading={history.isFetchingNextPage}
              >
                {t("notifications.inApp.loadMore")}
              </Button>
            </div>
          ) : null}
        </>
      )}
    </ShellPage>
  )
}
