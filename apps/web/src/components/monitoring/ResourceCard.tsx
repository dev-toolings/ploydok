// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { Button } from "@workspace/ui/components/button"

import { healthClass, memRatio } from "@ploydok/shared"
import {
  RiBox3Line,
  RiCpuLine,
  RiDatabase2Line,
  RiHistoryLine,
  RiPulseLine,
  RiRestartLine,
  RiServerLine,
  RiSettings3Line,
  RiWifiLine,
} from "@remixicon/react"

import { Badge } from "@workspace/ui/components/badge"
import { cn } from "@workspace/ui/lib/utils"
import { useTranslation } from "react-i18next"
import { MetricCardButton } from "./MetricCardButton"
import { MetricDetailDialog } from "./MetricDetailDialog"
import { CARD } from "./surface"
import type { ContainerSnapshot } from "@ploydok/shared"

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function formatUptime(seconds: number): string {
  if (seconds < 60) return `${seconds}s`
  const m = Math.floor(seconds / 60)
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  const rem = m % 60
  if (h < 24) return rem > 0 ? `${h}h ${rem}m` : `${h}h`
  const d = Math.floor(h / 24)
  const remH = h % 24
  return remH > 0 ? `${d}d ${remH}h` : `${d}d`
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  if (bytes < 1024 * 1024 * 1024)
    return `${(bytes / (1024 * 1024)).toFixed(0)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`
}

const KIND_STYLES = {
  app: { icon: RiBox3Line, labelKey: "app" },
  infra: { icon: RiServerLine, labelKey: "infra" },
  database: { icon: RiDatabase2Line, labelKey: "database" },
  agent: { icon: RiSettings3Line, labelKey: "agent" },
  unknown: { icon: RiBox3Line, labelKey: "unknown" },
} as const

const HEALTH_BADGE = {
  healthy: "success",
  warn: "warning",
  down: "destructive",
} as const

// ---------------------------------------------------------------------------
// ResourceCard
// ---------------------------------------------------------------------------

interface ResourceCardProps {
  snapshot: ContainerSnapshot
  cpuHistory: Array<number>
  memHistory: Array<number>
  onPing?: () => void
  pinging?: boolean
}

export function ResourceCard({
  snapshot,
  cpuHistory,
  memHistory,
  onPing,
  pinging = false,
}: ResourceCardProps) {
  const { t } = useTranslation("monitoring")
  const ratio = memRatio(snapshot)
  const ratioPercent = Math.round(ratio * 100)

  const memHistoryMB = React.useMemo(
    () => memHistory.map((v) => v / 1_048_576),
    [memHistory]
  )

  const [openMetric, setOpenMetric] = React.useState<null | "cpu" | "mem">(null)

  const cpuLast = cpuHistory.at(-1) ?? 0
  const memLastMB = memHistoryMB.at(-1) ?? 0

  const barColor =
    ratio > 0.85 ? "bg-neg-600" : ratio > 0.65 ? "bg-warn-600" : "bg-viz-400"
  const kind = KIND_STYLES[snapshot.kind ?? "unknown"]
  const KindIcon = kind.icon

  return (
    <div className={cn(CARD, "gap-3")}>
      {/* Header */}
      <header className="flex items-start gap-2">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex items-center gap-1.5">
            <Badge variant="secondary">
              <KindIcon aria-hidden="true" />
              {t(kind.labelKey)}
            </Badge>
            <Badge
              variant={HEALTH_BADGE[healthClass(snapshot)]}
              className="capitalize"
            >
              {snapshot.status}
            </Badge>
          </div>
          <p
            className="truncate text-sm font-medium text-foreground"
            title={snapshot.name}
          >
            {snapshot.name}
          </p>
          <p
            className="truncate font-mono text-[11px] leading-4 text-muted-foreground"
            title={snapshot.image}
          >
            {snapshot.image}
          </p>
        </div>

        {onPing ? (
          <Button
            type="button"
            variant="outline"
            size="icon"
            onClick={onPing}
            loading={pinging}
            className="shrink-0"
            aria-label={t("pingContainer")}
            title={t("pingTitle")}
          >
            <RiWifiLine />
          </Button>
        ) : null}
      </header>

      {/* Metrics — CPU + MEM sparklines side by side */}
      <div className="grid grid-cols-2 gap-2">
        <MetricCardButton
          metric="cpu"
          value={`${cpuLast.toFixed(2)} %`}
          history={cpuHistory}
          unit=" %"
          onClick={() => setOpenMetric("cpu")}
        />
        <MetricCardButton
          metric="mem"
          value={`${memLastMB.toFixed(1)} MB`}
          history={memHistoryMB}
          unit=" MB"
          onClick={() => setOpenMetric("mem")}
        />
      </div>

      {/* Memory usage meter */}
      <div className="space-y-1.5">
        <div className="flex items-baseline justify-between gap-2 text-[13px] leading-[18px] font-medium text-muted-foreground">
          <span>{t("memoryBudget")}</span>
          <span className="tabular-nums">
            <span className="text-foreground">
              {formatBytes(snapshot.mem_bytes)}
            </span>
            <span className="opacity-50"> / </span>
            <span>{formatBytes(snapshot.mem_limit_bytes)}</span>
            <span className="ml-1.5 opacity-50">{ratioPercent}%</span>
          </span>
        </div>
        <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#ebebeb] dark:bg-neutral-800">
          <div
            className={cn("h-full rounded-full transition-all", barColor)}
            style={{ width: `${Math.max(ratioPercent, 1.5)}%` }}
          />
        </div>
      </div>

      {/* Footer metadata — small row */}
      <footer className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <div className="flex items-center gap-3">
          <FootStat
            icon={RiHistoryLine}
            label={t("up")}
            value={formatUptime(snapshot.uptime_s)}
          />
          <FootStat
            icon={RiRestartLine}
            label={t("restarts")}
            value={String(snapshot.restart_count)}
            alert={snapshot.restart_count > 0}
          />
          <FootStat
            icon={RiCpuLine}
            label={t("avg")}
            value={`${snapshot.cpu_pct.toFixed(1)}%`}
          />
        </div>
        {snapshot.last_ping_ms !== undefined ? (
          <Badge
            variant={snapshot.last_ping_ok ? "success" : "destructive"}
            className="tabular-nums"
            title={snapshot.last_ping_ok ? t("pingOk") : t("pingFailed")}
          >
            <RiPulseLine aria-hidden="true" />
            {snapshot.last_ping_ms}ms
          </Badge>
        ) : null}
      </footer>

      <MetricDetailDialog
        open={openMetric !== null}
        onOpenChange={(o) => {
          if (!o) setOpenMetric(null)
        }}
        metric={openMetric ?? "cpu"}
        snapshot={snapshot}
        points={openMetric === "mem" ? memHistoryMB : cpuHistory}
      />
    </div>
  )
}

function FootStat({
  icon: Icon,
  label,
  value,
  alert,
}: {
  icon: React.ComponentType<{ className?: string }>
  label: string
  value: string
  alert?: boolean
}): React.JSX.Element {
  return (
    <span className="inline-flex items-center gap-1">
      <Icon
        className={cn("size-3.5", alert ? "text-amber-500" : "opacity-60")}
      />
      <span className="opacity-60">{label}</span>
      <span
        className={cn(
          "text-foreground/80 tabular-nums",
          alert && "text-amber-600 dark:text-amber-400"
        )}
      >
        {value}
      </span>
    </span>
  )
}
