// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { Link, createFileRoute } from "@tanstack/react-router"
import { useInfiniteQuery } from "@tanstack/react-query"
import {
  RiErrorWarningLine,
  RiNotification3Line,
  RiSettings3Line,
} from "@remixicon/react"
import { Button } from "@workspace/ui/components/button"
import { useTranslation } from "react-i18next"
import { createPageHead } from "../../lib/page-metadata"
import { ShellPage } from "../../components/layout/AppShell"
import { NotificationRow } from "../../components/notifications/NotificationRow"
import { resolveNotificationHref } from "../../lib/notification-destinations"
import { fetchNotificationHistory } from "../../lib/notifications"
import { useCurrentOrganizationSlug } from "../../lib/organizations"

export const Route = createFileRoute("/_authed/notifications")({
  head: createPageHead("notificationHistory"),
  component: NotificationHistoryPage,
})

const PAGE_SIZE = 50
const PANEL = "overflow-hidden rounded-2xl bg-panel"

function NotificationHistoryPage(): React.JSX.Element {
  const { t } = useTranslation("settings")
  const orgSlug = useCurrentOrganizationSlug()
  const history = useInfiniteQuery({
    queryKey: ["notifications", "history"],
    queryFn: ({ pageParam }) => fetchNotificationHistory(PAGE_SIZE, pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextBefore,
  })
  const items = history.data?.pages.flatMap((page) => page.items) ?? []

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
      ) : items.length === 0 ? (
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
