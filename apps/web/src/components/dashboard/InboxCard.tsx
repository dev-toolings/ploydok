// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { RiArrowRightLine, RiCheckDoubleLine } from "@remixicon/react"
import { Link } from "@tanstack/react-router"
import { Badge } from "@workspace/ui/components/badge"
import { Button } from "@workspace/ui/components/button"
import { useTranslation } from "react-i18next"
import { resolveNotificationHref } from "../../lib/notification-destinations"
import { inboxMessages, useNotifications } from "../../lib/notifications"
import { NotificationRow } from "../notifications/NotificationRow"

const MAX_MESSAGES = 5
const LIST = "overflow-hidden rounded-[10px] bg-panel-inset"

export function InboxCard({
  orgSlug,
}: {
  orgSlug: string
}): React.JSX.Element {
  const { t } = useTranslation("workspace")
  const { state, markAllRead, markReadFailed, historyLoading, historyFailed } =
    useNotifications()
  const messages = inboxMessages(state.items)
  const unread = messages.filter((item) => item.t > state.lastReadAt).length

  return (
    <section
      aria-labelledby="dashboard-inbox"
      className="flex min-w-0 flex-col gap-3 rounded-2xl bg-panel p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="flex items-center gap-2">
          <h2
            id="dashboard-inbox"
            className="text-sm font-medium text-muted-foreground"
          >
            {t("dashboard.inbox.title")}
          </h2>
          {/* The cursor is unknown until hydrated: every message would count. */}
          {state.hydrated && unread > 0 ? (
            <Badge variant="secondary" className="tabular-nums">
              {t("dashboard.inbox.unread", { count: unread })}
            </Badge>
          ) : null}
        </div>
        <div className="flex items-center gap-4">
          {state.hydrated && unread > 0 ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={markAllRead}
            >
              <RiCheckDoubleLine aria-hidden="true" className="size-4" />
              {t("dashboard.inbox.markAllRead")}
            </Button>
          ) : null}
          <Link
            to="/notifications"
            className="inline-flex items-center gap-1 rounded-sm text-sm font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            {t("dashboard.viewAll")}
            <RiArrowRightLine aria-hidden="true" className="size-4" />
          </Link>
        </div>
      </div>

      {markReadFailed ? (
        <p role="alert" className="text-sm text-destructive">
          {t("dashboard.inbox.readFailed")}
        </p>
      ) : null}

      {messages.length > 0 ? (
        <ul className={`${LIST} divide-y divide-border/60`}>
          {messages.slice(0, MAX_MESSAGES).map((item) => (
            <li key={item.id}>
              <NotificationRow
                item={item}
                href={resolveNotificationHref(item, orgSlug)}
                read={state.hydrated && item.t <= state.lastReadAt}
              />
            </li>
          ))}
        </ul>
      ) : historyLoading ? (
        <div
          aria-busy="true"
          className={`${LIST} divide-y divide-border/60`}
        >
          {Array.from({ length: MAX_MESSAGES }).map((_, index) => (
            <div key={index} className="flex items-start gap-2 px-3 py-2">
              <div className="mt-0.5 size-4 skeleton-surface rounded-full" />
              <div className="flex-1 space-y-1.5">
                <div className="h-4 w-2/3 max-w-md skeleton-surface rounded" />
                <div className="h-3 w-24 skeleton-surface rounded" />
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className={`${LIST} px-6 py-8 text-center`}>
          <p
            role={historyFailed ? "alert" : undefined}
            className="text-sm font-medium text-foreground"
          >
            {t(
              historyFailed
                ? "dashboard.inbox.loadFailed"
                : "dashboard.inbox.empty"
            )}
          </p>
          {historyFailed ? null : (
            <p className="mx-auto mt-1 max-w-md text-[13px] leading-[18px] text-muted-foreground">
              {t("dashboard.inbox.emptyHint")}
            </p>
          )}
        </div>
      )}
    </section>
  )
}
