// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import {
  RiCheckboxCircleFill,
  RiCloseCircleFill,
  RiErrorWarningLine,
  RiQuestionLine,
} from "@remixicon/react"
import { cn } from "@workspace/ui/lib/utils"
import { useTranslation } from "react-i18next"
import { useSystemHealth } from "../../lib/system-health"
import { ALERT, CARD } from "./surface"
import type { ComponentStatus } from "../../lib/system-health"

const STATUS_STYLES: Record<
  ComponentStatus,
  {
    icon: React.ComponentType<{ className?: string }>
    textKey: "system.ok" | "system.degradedBadge" | "down" | "system.unknown"
    cls: string
  }
> = {
  ok: {
    icon: RiCheckboxCircleFill,
    textKey: "system.ok",
    cls: "text-emerald-600 dark:text-emerald-400",
  },
  degraded: {
    icon: RiErrorWarningLine,
    textKey: "system.degradedBadge",
    cls: "text-amber-600 dark:text-amber-400",
  },
  down: {
    icon: RiCloseCircleFill,
    textKey: "down",
    cls: "text-destructive",
  },
  unknown: {
    icon: RiQuestionLine,
    textKey: "system.unknown",
    cls: "text-muted-foreground",
  },
}

export function SystemHealthCard(): React.JSX.Element {
  const { t } = useTranslation("monitoring")
  const { data, isLoading, error } = useSystemHealth()

  if (isLoading) {
    return (
      <div aria-busy="true" className={CARD}>
        <div className="h-6 w-64 max-w-full skeleton-surface rounded" />
      </div>
    )
  }

  if (error || !data) {
    return (
      <div role="alert" className={ALERT}>
        <p className="font-mono text-xs opacity-80">
          system_health_unreachable
        </p>
        <p className="mt-1">{error?.message ?? t("system.noData")}</p>
      </div>
    )
  }

  const overall = STATUS_STYLES[data.ok ? "ok" : "degraded"]

  return (
    <section
      aria-label={t("system.title")}
      className={cn(
        CARD,
        "flex-row flex-wrap items-center justify-between gap-x-6 gap-y-3"
      )}
    >
      <p className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm font-medium text-foreground">
        <overall.icon
          aria-hidden="true"
          className={cn("size-4 shrink-0", overall.cls)}
        />
        <span className="text-muted-foreground">{t("system.label")}</span>
        {data.ok ? t("system.operational") : t("system.degraded")}
        <span className="font-mono text-xs font-normal text-muted-foreground">
          v{data.version}
        </span>
      </p>
      <dl className="flex min-w-0 flex-wrap items-center gap-x-5 gap-y-2">
        <ComponentCell
          label={t("system.database")}
          status={data.components.db.status}
          detail={
            data.components.db.latency_ms !== undefined
              ? `${data.components.db.latency_ms} ms`
              : data.components.db.error
          }
        />
        <ComponentCell
          label={t("system.agent")}
          status={data.components.agent.status}
          detail={data.components.agent.error}
        />
        <ComponentCell
          label={t("system.caddy")}
          status={data.components.caddy.status}
          detail={data.components.caddy.error}
        />
      </dl>
    </section>
  )
}

function ComponentCell({
  label,
  status,
  detail,
}: {
  label: string
  status: ComponentStatus
  detail?: string
}): React.JSX.Element {
  const { t } = useTranslation("monitoring")
  const s = STATUS_STYLES[status]
  return (
    <div className="flex min-w-0 items-center gap-1.5 text-[13px] leading-[18px] font-medium">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="flex min-w-0 items-center gap-1">
        <s.icon aria-hidden="true" className={cn("size-4 shrink-0", s.cls)} />
        <span className={s.cls}>{t(s.textKey)}</span>
        {detail ? (
          <span className="min-w-0 font-mono text-[11px] leading-4 font-normal break-words text-muted-foreground">
            {detail}
          </span>
        ) : null}
      </dd>
    </div>
  )
}
