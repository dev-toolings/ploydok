// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import {
  RiAlertLine,
  RiCheckboxCircleLine,
  RiCloseCircleLine,
  RiInformationLine,
  RiRefreshLine,
} from "@remixicon/react"
import { Link } from "@tanstack/react-router"
import { Badge } from "@workspace/ui/components/badge"
import { cn } from "@workspace/ui/lib/utils"
import { useTranslation } from "react-i18next"
import { describeNotification } from "../../lib/notifications"
import type {
  NotificationEvent,
  NotificationType,
} from "../../lib/notifications"

type Tone = "success" | "failure" | "warning" | "progress" | "neutral"

const TONE_BY_TYPE: Partial<Record<NotificationType, Tone>> = {
  "build.succeeded": "success",
  "deploy.status_change": "success",
  "deploy.succeeded": "success",
  "provider.sync.completed": "success",
  "app.deleted": "success",
  "app.stopped": "success",
  "backup.succeeded": "success",
  "app.autohealed": "success",
  "image.auto_updated": "success",
  "system.cleanup.completed": "success",
  "db.rotated": "success",
  "webhook.rotated": "success",
  "build.failed": "failure",
  "build.cancelled": "failure",
  "deploy.failed": "failure",
  "provider.sync.failed": "failure",
  "app.delete.failed": "failure",
  "app.stop.failed": "failure",
  "backup.failed": "failure",
  "cron.failed": "failure",
  "cron.recovered": "success",
  "app.autoheal_failed": "failure",
  "system.cleanup.failed": "failure",
  "system.builds.blocked": "failure",
  "system.disk.pressure": "warning",
  "backup.stale": "warning",
  "cve.detected": "warning",
  "provider.sync.started": "progress",
  "app.delete.queued": "progress",
  "app.stop.queued": "progress",
}

const TONE_ICON: Record<
  Tone,
  { icon: React.ComponentType<{ className?: string }>; className: string }
> = {
  success: { icon: RiCheckboxCircleLine, className: "text-emerald-500" },
  failure: { icon: RiCloseCircleLine, className: "text-red-500" },
  warning: { icon: RiAlertLine, className: "text-amber-500" },
  progress: { icon: RiRefreshLine, className: "text-blue-500" },
  neutral: { icon: RiInformationLine, className: "text-muted-foreground" },
}

const MINUTE = 60
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

function relativeTime(t: number, locale: string): string {
  const seconds = Math.round((t - Date.now()) / 1000)
  const format = new Intl.RelativeTimeFormat(locale, { numeric: "auto" })
  const age = Math.abs(seconds)
  if (age < MINUTE) return format.format(Math.min(seconds, 0), "second")
  if (age < HOUR) return format.format(Math.round(seconds / MINUTE), "minute")
  if (age < DAY) return format.format(Math.round(seconds / HOUR), "hour")
  return format.format(Math.round(seconds / DAY), "day")
}

const ROW =
  "flex w-full items-start gap-2 px-3 py-2 text-left transition-colors outline-none"

export function NotificationRow({
  item,
  href,
  unread,
  showDate = false,
  onNavigate,
}: {
  item: NotificationEvent
  /** Destination of the notification, null when it has none. */
  href: string | null
  /** Marks the row with a badge. The others are dimmed. */
  unread: boolean
  /** Adds the absolute date next to the relative time. */
  showDate?: boolean
  onNavigate?: () => void
}): React.JSX.Element {
  const { t, i18n } = useTranslation("settings")
  const tone = TONE_ICON[TONE_BY_TYPE[item.type] ?? "neutral"]
  const { title, detail } = describeNotification(item)
  const absolute = new Intl.DateTimeFormat(i18n.language, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(item.t)

  const content = (
    <>
      <tone.icon
        aria-hidden="true"
        className={cn("mt-0.5 size-4 shrink-0", tone.className)}
      />
      <div className={cn("min-w-0 flex-1", !unread && "opacity-60")}>
        <p className="text-[13px] leading-5 break-words text-foreground">
          {title}
        </p>
        {detail ? (
          <p className="text-xs leading-4 break-words text-muted-foreground">
            {detail}
          </p>
        ) : null}
        <p className="text-[11px] leading-4 text-muted-foreground">
          <time dateTime={new Date(item.t).toISOString()} title={absolute}>
            {relativeTime(item.t, i18n.language)}
          </time>
          {showDate ? ` · ${absolute}` : null}
        </p>
      </div>
      {unread ? (
        <Badge variant="destructive">{t("notifications.inApp.unread")}</Badge>
      ) : null}
    </>
  )

  if (!href) return <div className={ROW}>{content}</div>

  return (
    <Link
      to={href}
      onClick={onNavigate}
      className={cn(ROW, "hover:bg-muted/70 focus-visible:bg-muted/70")}
    >
      {content}
    </Link>
  )
}
