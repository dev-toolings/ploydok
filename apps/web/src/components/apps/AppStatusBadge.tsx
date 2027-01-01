// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { useTranslation } from "react-i18next"
import { Skeleton } from "@workspace/ui/components/skeleton"
import type { AppStatus } from "@ploydok/shared"
import type { TFunction } from "i18next"

// ---------------------------------------------------------------------------
// Styles per status
// ---------------------------------------------------------------------------

const STATUS_STYLE: Record<
  AppStatus,
  { className: string; pulse: boolean }
> = {
  created: {
    className: "bg-muted text-muted-foreground",
    pulse: false,
  },
  running: {
    className: "bg-pos-100 dark:bg-[#192e03]/60 text-pos-700 dark:text-[#9ae600]",
    pulse: false,
  },
  serving: {
    className: "bg-pos-100 dark:bg-[#192e03]/60 text-pos-700 dark:text-[#9ae600]",
    pulse: false,
  },
  building: {
    className: "bg-brand-100 dark:bg-[#162456]/60 text-brand-700 dark:text-[#51a2ff]",
    pulse: true,
  },
  restarting: {
    className: "bg-warn-100 dark:bg-[#432004]/60 text-warn-700 dark:text-[#fdc700]",
    pulse: true,
  },
  deleting: {
    className: "bg-orange-100 dark:bg-[#441306]/60 text-orange-800 dark:text-[#ff8904]",
    pulse: true,
  },
  failed: {
    className: "bg-neg-100 dark:bg-[#4d0218]/60 text-neg-700 dark:text-[#ff637e]",
    pulse: false,
  },
  stopped: {
    className: "bg-muted text-muted-foreground",
    pulse: false,
  },
  pending: {
    className: "bg-muted text-muted-foreground",
    pulse: false,
  },
}

const DELETION_QUEUED_STYLE = {
  className: "bg-warn-100 dark:bg-[#432004]/60 text-warn-700 dark:text-[#fdc700]",
  pulse: false,
}

function statusLabel(status: AppStatus, t: TFunction<"apps">): string {
  const key = `status.${status}` as const
  return t(key)
}

// ---------------------------------------------------------------------------
// AppStatusBadge
// ---------------------------------------------------------------------------

type Health = "healthy" | "unhealthy"

const HEALTH_STYLE: Record<
  Health,
  { className: string; pulse: boolean }
> = {
  healthy: {
    className: "bg-pos-100 dark:bg-[#192e03]/60 text-pos-700 dark:text-[#9ae600]",
    pulse: false,
  },
  unhealthy: {
    className: "bg-orange-100 dark:bg-[#441306]/60 text-orange-800 dark:text-[#ff8904]",
    pulse: true,
  },
}

interface AppStatusBadgeProps {
  status: AppStatus
  health?: Health | null
  /** Health is still being fetched: hold its place next to a running app. */
  healthLoading?: boolean
  /** The app waits for the worker to finish the deletions before it. */
  deletionQueued?: boolean
  className?: string
}

function Pill({
  label,
  className,
  pulse,
  ariaLabel,
}: {
  label: string
  className: string
  pulse: boolean
  ariaLabel: string
}): React.JSX.Element {
  return (
    <span
      className={[
        "inline-flex shrink-0 items-center gap-1.5 rounded-md px-2.5 py-0.5 text-xs font-medium",
        className,
      ]
        .filter(Boolean)
        .join(" ")}
      role="status"
      aria-label={ariaLabel}
    >
      <span
        className={[
          "size-1.5 rounded-full bg-current",
          pulse ? "animate-pulse" : "",
        ]
          .filter(Boolean)
          .join(" ")}
        aria-hidden="true"
      />
      {label}
    </span>
  )
}

export function AppStatusBadge({
  status,
  health,
  healthLoading = false,
  deletionQueued = false,
  className,
}: AppStatusBadgeProps): React.JSX.Element {
  const { t } = useTranslation("apps")
  const deleting = status === "deleting"
  const queued = deleting && deletionQueued
  const style = queued
    ? DELETION_QUEUED_STYLE
    : (STATUS_STYLE[status] ?? STATUS_STYLE.pending)
  const label = queued ? t("status.deletionQueued") : statusLabel(status, t)
  // Containers still answer while an app is deleted: that says nothing useful.
  const shownHealth = deleting ? null : health
  const healthStyle = shownHealth ? HEALTH_STYLE[shownHealth] : null
  const healthLabel = shownHealth ? t(`status.${shownHealth}`) : null

  return (
    <span
      className={["inline-flex shrink-0 items-center gap-1.5", className ?? ""]
        .filter(Boolean)
        .join(" ")}
    >
      <Pill
        label={label}
        className={style.className}
        pulse={style.pulse}
        ariaLabel={t("status.aria", { label })}
      />
      {healthStyle && healthLabel ? (
        <Pill
          label={healthLabel}
          className={healthStyle.className}
          pulse={healthStyle.pulse}
          ariaLabel={t("status.healthAria", { label: healthLabel })}
        />
      ) : healthLoading && status === "running" ? (
        <Skeleton className="h-5 w-[76px]" />
      ) : null}
    </span>
  )
}
