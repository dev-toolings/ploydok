// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import {
  RiNotification3Fill,
  RiNotification3Line,
  RiSettings3Line,
} from "@remixicon/react"
import { Link } from "@tanstack/react-router"
import { useTranslation } from "react-i18next"
import { Skeleton } from "@workspace/ui/components/skeleton"
import { resolveNotificationHref } from "../../lib/notification-destinations"
import { useNotifications } from "../../lib/notifications"
import { useCurrentOrganizationSlug } from "../../lib/organizations"
import { NotificationRow } from "../notifications/NotificationRow"

function cx(...values: Array<string | false | null | undefined>): string {
  return values.filter(Boolean).join(" ")
}

export function NotificationBell(): React.JSX.Element {
  const { t } = useTranslation("settings")
  const { state, markAllRead, markReadFailed, historyLoading } =
    useNotifications()
  const orgSlug = useCurrentOrganizationSlug()
  const [open, setOpen] = React.useState(false)
  const containerRef = React.useRef<HTMLDivElement>(null)

  const badgeLabel =
    state.unreadCount > 9
      ? "9+"
      : state.unreadCount > 0
        ? String(state.unreadCount)
        : null

  const close = React.useCallback((): void => setOpen(false), [])

  // Mark all read when the popover closes (open: true → false).
  const prevOpenRef = React.useRef(open)
  React.useEffect(() => {
    if (prevOpenRef.current && !open) {
      markAllRead()
    }
    prevOpenRef.current = open
  }, [open, markAllRead])

  React.useEffect(() => {
    if (!open) return
    const handleClick = (e: MouseEvent): void => {
      if (
        containerRef.current &&
        !containerRef.current.contains(e.target as Node)
      ) {
        setOpen(false)
      }
    }
    document.addEventListener("click", handleClick)
    return () => document.removeEventListener("click", handleClick)
  }, [open])

  return (
    <div ref={containerRef} className="relative">
      {/* Bell button */}
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-label={
          state.unreadCount > 0
            ? t("notifications.inApp.bellUnread", { count: state.unreadCount })
            : t("notifications.inApp.title")
        }
        aria-expanded={open}
        title={markReadFailed ? t("notifications.markReadFailed") : undefined}
        className={cx(
          "relative flex size-8 cursor-pointer items-center justify-center rounded-full transition-colors outline-none hover:bg-sidebar-accent/60 focus-visible:ring-2 focus-visible:ring-ring",
          open && "bg-sidebar-accent/60"
        )}
      >
        {open ? (
          <RiNotification3Fill className="size-4" />
        ) : (
          <RiNotification3Line className="size-4" />
        )}

        {/* Unread badge */}
        {badgeLabel !== null ? (
          <span
            aria-hidden="true"
            className="absolute -top-0.5 -right-0.5 flex min-w-[16px] items-center justify-center rounded-full bg-red-500 px-0.5 text-[9px] leading-4 font-semibold text-white"
          >
            {badgeLabel}
          </span>
        ) : null}
      </button>

      {/* Connected dot */}
      {state.connected ? (
        <span
          aria-hidden
          className="absolute -right-0.5 -bottom-0.5 size-2 animate-pulse rounded-full bg-emerald-500 ring-1 ring-background"
        />
      ) : null}

      {markReadFailed && !open ? (
        <span className="sr-only" role="status">
          {t("notifications.markReadFailed")}
        </span>
      ) : null}

      {/* Dropdown */}
      {open ? (
        <div className="fixed top-14 right-2 left-2 z-50 overflow-hidden rounded-md border border-border bg-popover shadow-md sm:absolute sm:top-full sm:right-0 sm:left-auto sm:mt-2 sm:w-[min(22rem,calc(100vw-2rem))]">
          <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
            <span className="text-[13px] font-medium">
              {t("notifications.inApp.title")}
            </span>
            <Link
              to="/settings/notifications"
              onClick={close}
              aria-label={t("notifications.inApp.channels")}
              title={t("notifications.inApp.channels")}
              className="flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            >
              <RiSettings3Line aria-hidden="true" className="size-4" />
            </Link>
          </div>

          {markReadFailed ? (
            <p className="border-b border-border px-3 py-2 text-sm text-destructive">
              {t("notifications.markReadFailed")}
            </p>
          ) : null}

          {/* The 20 latest events. Read ones stay, dimmed: closing the bell
              marks everything read and must not make the list vanish. */}
          <div className="max-h-[60vh] overflow-y-auto sm:max-h-96">
            {state.items.length === 0 && historyLoading ? (
              <div className="space-y-4 px-3 py-3" aria-busy="true">
                {[0, 1, 2].map((row) => (
                  <div key={row} className="space-y-1.5">
                    <Skeleton className="h-3 w-3/4" />
                    <Skeleton className="h-2.5 w-24" />
                  </div>
                ))}
              </div>
            ) : state.items.length === 0 ? (
              <p className="px-3 py-6 text-center text-[13px] text-muted-foreground">
                {t("notifications.inApp.empty")}
              </p>
            ) : (
              <ul className="divide-y divide-border">
                {state.items.map((item) => (
                  <li key={item.id}>
                    <NotificationRow
                      item={item}
                      href={resolveNotificationHref(item, orgSlug)}
                      read={item.t <= state.lastReadAt}
                      onNavigate={close}
                    />
                  </li>
                ))}
              </ul>
            )}
          </div>

          <Link
            to="/notifications"
            onClick={close}
            className="block border-t border-border px-3 py-2 text-center text-[13px] font-medium text-foreground transition-colors outline-none hover:bg-muted/70 focus-visible:bg-muted/70"
          >
            {t("notifications.inApp.viewAll")}
          </Link>
        </div>
      ) : null}
    </div>
  )
}
