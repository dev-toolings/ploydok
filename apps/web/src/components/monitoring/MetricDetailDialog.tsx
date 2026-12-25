// SPDX-License-Identifier: AGPL-3.0-only
//
// MetricDetailDialog — panneau de télémétrie plein pour un container, avec
// chart Recharts, stats hero (current/min/avg/max), threshold-aware accent,
// live indicator SSE, et progress bar pour la mémoire.

import * as React from "react"
import {
  Area,
  AreaChart,
  CartesianGrid,
  ReferenceDot,
  ReferenceLine,
  XAxis,
  YAxis,
} from "recharts"
import {
  RiArrowDownLine,
  RiArrowRightLine,
  RiArrowUpLine,
  RiCpuLine,
  RiDatabase2Line,
  RiPulseLine,
  RiRestartLine,
  RiTimeLine,
} from "@remixicon/react"

import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
} from "@workspace/ui/components/chart"
import { Badge } from "@workspace/ui/components/badge"
import { cn } from "@workspace/ui/lib/utils"
import { healthClass } from "@ploydok/shared"
import { useTranslation } from "react-i18next"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "../i18n/dialog"
import i18n from "../../lib/i18n"
import { CARD } from "./surface"
import type { ChartConfig } from "@workspace/ui/components/chart"

import type { ContainerSnapshot } from "@ploydok/shared"

interface MetricDetailDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  metric: "cpu" | "mem"
  snapshot: ContainerSnapshot
  /** Points en unité native: % pour CPU, MB pour mem. */
  points: Array<number>
  stepSeconds?: number
}

type Severity = "ok" | "warn" | "danger"

const METRIC_STYLES = {
  cpu: { icon: RiCpuLine, titleKey: "cpuUsage", unit: " %", decimals: 2 },
  mem: {
    icon: RiDatabase2Line,
    titleKey: "memoryUsage",
    unit: " MB",
    decimals: 1,
  },
} as const

// One series, one colour: the dashboard's chart blue reads on both themes.
const LINE_COLOR = "var(--chart-1)"
const GRADIENT_ID = "fill-metric-detail"
const AXIS_TICK = {
  fontFamily: "var(--font-sans)",
  fontSize: 11,
  fill: "var(--muted-foreground)",
}

const SEVERITY_TEXT: Record<Severity, string> = {
  ok: "text-foreground",
  warn: "text-amber-600 dark:text-amber-400",
  danger: "text-destructive",
}
const SEVERITY_BAR: Record<Severity, string> = {
  ok: "bg-viz-400",
  warn: "bg-warn-600",
  danger: "bg-neg-600",
}
const HEALTH_BADGE = {
  healthy: "success",
  warn: "warning",
  down: "destructive",
} as const

export function MetricDetailDialog({
  open,
  onOpenChange,
  metric,
  snapshot,
  points,
  stepSeconds = 5,
}: MetricDetailDialogProps): React.JSX.Element {
  const { t } = useTranslation("monitoring")
  const style = METRIC_STYLES[metric]
  const Icon = style.icon
  const title = t(style.titleKey)

  // Memory limit in MB for severity computation + progress bar.
  const memLimitMB = snapshot.mem_limit_bytes
    ? snapshot.mem_limit_bytes / (1024 * 1024)
    : 0

  const { current, min, max, avg, trimmed, data } = React.useMemo(() => {
    const recent = points.slice(-60)
    if (recent.length === 0) {
      return { current: 0, min: 0, max: 0, avg: 0, trimmed: recent, data: [] }
    }
    const last = recent[recent.length - 1] ?? 0
    const m = Math.max(...recent)
    const lo = Math.min(...recent)
    const a = recent.reduce((acc, v) => acc + v, 0) / recent.length
    const n = recent.length
    const d = recent.map((v, i) => ({
      t: -(n - 1 - i) * stepSeconds,
      value: v,
    }))
    return { current: last, min: lo, max: m, avg: a, trimmed: recent, data: d }
  }, [points, stepSeconds])

  const formatValue = React.useCallback(
    (v: number): string => `${v.toFixed(style.decimals)}${style.unit}`,
    [style.decimals, style.unit]
  )

  const severity: Severity = React.useMemo(() => {
    if (metric === "cpu") {
      if (current >= 80) return "danger"
      if (current >= 50) return "warn"
      return "ok"
    }
    if (memLimitMB <= 0) return "ok"
    const ratio = current / memLimitMB
    if (ratio >= 0.9) return "danger"
    if (ratio >= 0.7) return "warn"
    return "ok"
  }, [metric, current, memLimitMB])

  const memUsagePercent =
    metric === "mem" && memLimitMB > 0
      ? Math.min(100, (current / memLimitMB) * 100)
      : null

  // Trend: current vs average. Only meaningful with ≥ 2 points.
  const trend = React.useMemo(() => {
    if (trimmed.length < 2) return null
    const delta = current - avg
    const epsilon = metric === "cpu" ? 0.5 : 1 // ignore noise
    if (Math.abs(delta) < epsilon) return { dir: "flat" as const, delta }
    return { dir: delta > 0 ? ("up" as const) : ("down" as const), delta }
  }, [trimmed.length, current, avg, metric])

  const chartConfig: ChartConfig = {
    value: {
      label: title,
      color: LINE_COLOR,
    },
  }

  // Y scale: round ticks over a band at least 20% of the value wide. Tighter
  // than that and 0.1 MB of noise draws as a mountain range; a 0-based scale
  // flattens every reading into a filled rectangle.
  const yScale = React.useMemo(() => niceScale(min, max), [min, max])
  const xTicks = computeXTicks(trimmed.length, stepSeconds)

  // Live freshness — pulsing dot in header.
  const liveness = React.useMemo(() => {
    const ageSec = snapshot.last_seen_ms
      ? Math.max(0, Math.floor((Date.now() - snapshot.last_seen_ms) / 1000))
      : Infinity
    if (ageSec <= 10) return { tone: "ok" as const, label: "live", ageSec }
    if (ageSec <= 30) return { tone: "warn" as const, label: "stale", ageSec }
    return { tone: "down" as const, label: "offline", ageSec }
  }, [snapshot.last_seen_ms])

  const empty = trimmed.length < 2

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="gap-4 p-5 sm:max-w-2xl">
        <DialogHeader className="min-w-0 gap-1.5 pr-8 text-left">
          <div className="flex items-center gap-2 text-sm font-medium text-muted-foreground">
            <Icon aria-hidden="true" className="size-4 shrink-0" />
            {title}
            <LiveBadge tone={liveness.tone} ageSec={liveness.ageSec} />
          </div>
          <DialogTitle
            className="truncate text-base leading-6 font-medium"
            title={snapshot.name}
          >
            {snapshot.name}
          </DialogTitle>
          <DialogDescription asChild>
            <div className="flex min-w-0 items-center gap-1.5">
              {snapshot.kind ? (
                <Badge variant="secondary" className="capitalize">
                  {snapshot.kind}
                </Badge>
              ) : null}
              <Badge
                variant={HEALTH_BADGE[healthClass(snapshot)]}
                className="capitalize"
              >
                {snapshot.status}
              </Badge>
              <span
                className="min-w-0 truncate font-mono text-[11px] leading-4 text-muted-foreground"
                title={snapshot.image}
              >
                {snapshot.image}
              </span>
            </div>
          </DialogDescription>
        </DialogHeader>

        <section className={cn(CARD, "gap-4")}>
          <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="text-sm font-medium text-muted-foreground">
                {t("current")}
              </span>
              <div className="flex flex-wrap items-center gap-2">
                <span
                  className={cn(
                    "text-4xl leading-10 font-medium whitespace-nowrap tabular-nums",
                    SEVERITY_TEXT[severity]
                  )}
                >
                  {formatValue(current)}
                </span>
                <TrendBadge
                  trend={trend}
                  formatDelta={(d) =>
                    `${d > 0 ? "+" : ""}${d.toFixed(style.decimals)}${style.unit}`
                  }
                />
              </div>
            </div>
            <dl className="grid grid-cols-3 gap-x-6">
              <RangeStat label={t("min")} value={formatValue(min)} />
              <RangeStat label={t("avg")} value={formatValue(avg)} dashed />
              <RangeStat label={t("max")} value={formatValue(max)} />
            </dl>
          </div>

          {memUsagePercent !== null ? (
            <div className="flex flex-col gap-1.5">
              <div className="flex items-baseline justify-between gap-3 text-[13px] leading-[18px] font-medium text-muted-foreground">
                <span>{t("limitUsage")}</span>
                <span className="tabular-nums">
                  <span className="text-foreground">
                    {memUsagePercent.toFixed(1)}%
                  </span>{" "}
                  {t("ofLimit", {
                    limit: formatBytes(snapshot.mem_limit_bytes),
                  })}
                </span>
              </div>
              <div className="h-1.5 overflow-hidden rounded-full bg-[#ebebeb] dark:bg-neutral-800">
                <div
                  className={cn(
                    "h-full rounded-full transition-[width] duration-500 motion-reduce:transition-none",
                    SEVERITY_BAR[severity]
                  )}
                  style={{
                    width: `${Math.max(memUsagePercent, 1.5)}%`,
                  }}
                />
              </div>
            </div>
          ) : null}
        </section>

        <section className={cn(CARD, "p-3")}>
          {empty ? (
            <EmptyChart height={240} />
          ) : (
            <ChartContainer
              config={chartConfig}
              className="aspect-auto h-[240px] w-full"
            >
              <AreaChart
                accessibilityLayer
                data={data}
                margin={{ top: 12, right: 12, left: 0, bottom: 0 }}
              >
                <defs>
                  <linearGradient id={GRADIENT_ID} x1="0" y1="0" x2="0" y2="1">
                    <stop
                      offset="0%"
                      stopColor={LINE_COLOR}
                      stopOpacity={0.2}
                    />
                    <stop
                      offset="100%"
                      stopColor={LINE_COLOR}
                      stopOpacity={0}
                    />
                  </linearGradient>
                </defs>
                <CartesianGrid
                  vertical={false}
                  stroke="var(--panel-border)"
                  strokeOpacity={0.5}
                />
                <XAxis
                  dataKey="t"
                  type="number"
                  domain={["dataMin", 0]}
                  ticks={xTicks}
                  tickFormatter={formatXTick}
                  axisLine={false}
                  tickLine={false}
                  tickMargin={8}
                  tick={AXIS_TICK}
                />
                <YAxis
                  domain={yScale.domain}
                  ticks={yScale.ticks}
                  tickFormatter={(v: number) => v.toFixed(yScale.decimals)}
                  axisLine={false}
                  tickLine={false}
                  width={44}
                  tick={AXIS_TICK}
                />
                <ReferenceLine
                  y={avg}
                  stroke="var(--muted-foreground)"
                  strokeDasharray="4 4"
                  strokeOpacity={0.7}
                />
                <ChartTooltip
                  cursor={{
                    stroke: "var(--muted-foreground)",
                    strokeWidth: 1,
                    strokeOpacity: 0.4,
                  }}
                  content={
                    <ChartTooltipContent
                      hideLabel
                      hideIndicator
                      formatter={(value, _name, item) => (
                        <div className="flex flex-col gap-0.5">
                          <span className="text-muted-foreground">
                            {formatAgo((item.payload as { t: number }).t)}
                          </span>
                          <span className="text-sm font-medium text-foreground tabular-nums">
                            {formatValue(
                              typeof value === "number" ? value : Number(value)
                            )}
                          </span>
                        </div>
                      )}
                    />
                  }
                />
                <Area
                  type="linear"
                  dataKey="value"
                  stroke={LINE_COLOR}
                  strokeWidth={1.5}
                  strokeLinejoin="round"
                  strokeLinecap="round"
                  fill={`url(#${GRADIENT_ID})`}
                  baseValue="dataMin"
                  isAnimationActive={false}
                  activeDot={{ r: 4, stroke: "var(--panel)", strokeWidth: 2 }}
                />
                <ReferenceDot
                  x={0}
                  y={current}
                  r={3.5}
                  fill={LINE_COLOR}
                  stroke="var(--panel)"
                  strokeWidth={2}
                />
              </AreaChart>
            </ChartContainer>
          )}
        </section>

        <dl className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-muted-foreground tabular-nums">
          <FooterStat
            icon={<RiTimeLine aria-hidden="true" className="size-3.5" />}
            label={t("up")}
            value={formatUptime(snapshot.uptime_s)}
          />
          <FooterStat
            icon={<RiRestartLine aria-hidden="true" className="size-3.5" />}
            label={t("restarts")}
            value={String(snapshot.restart_count)}
            emphasize={snapshot.restart_count > 0}
          />
          <FooterStat
            icon={<RiPulseLine aria-hidden="true" className="size-3.5" />}
            label={t("samples")}
            value={`${trimmed.length}/60`}
          />
          <FooterStat label={t("interval")} value={`${stepSeconds}s`} />
        </dl>
      </DialogContent>
    </Dialog>
  )
}

// ---------------------------------------------------------------------------
// Sous-composants locaux
// ---------------------------------------------------------------------------

function TrendBadge({
  trend,
  formatDelta,
}: {
  trend: { dir: "up" | "down" | "flat"; delta: number } | null
  formatDelta: (d: number) => string
}): React.JSX.Element | null {
  const { t } = useTranslation("monitoring")
  if (!trend) return null
  const TrendIcon =
    trend.dir === "up"
      ? RiArrowUpLine
      : trend.dir === "down"
        ? RiArrowDownLine
        : RiArrowRightLine
  return (
    <Badge
      variant={trend.dir === "up" ? "warning" : "secondary"}
      className="tabular-nums"
      title={
        trend.dir === "flat"
          ? t("stable")
          : trend.dir === "up"
            ? t("aboveAverage")
            : t("belowAverage")
      }
    >
      <TrendIcon aria-hidden="true" />
      {trend.dir === "flat" ? t("stable") : formatDelta(trend.delta)}
    </Badge>
  )
}

function RangeStat({
  label,
  value,
  dashed = false,
}: {
  label: string
  value: string
  /** Legend key for the dashed average line of the chart. */
  dashed?: boolean
}): React.JSX.Element {
  return (
    <div className="flex flex-col gap-0.5">
      <dt className="flex items-center gap-1.5 text-[13px] leading-[18px] font-medium text-muted-foreground capitalize">
        {dashed ? (
          <span
            aria-hidden="true"
            className="w-3 border-t border-dashed border-muted-foreground"
          />
        ) : null}
        {label}
      </dt>
      <dd className="text-sm font-medium whitespace-nowrap text-foreground tabular-nums">
        {value}
      </dd>
    </div>
  )
}

function FooterStat({
  icon,
  label,
  value,
  emphasize,
}: {
  icon?: React.ReactNode
  label: string
  value: string
  emphasize?: boolean
}): React.JSX.Element {
  return (
    <div className="flex items-center gap-1.5">
      {icon}
      <dt>{label}</dt>
      <dd
        className={cn(
          "font-medium text-foreground",
          emphasize && "text-amber-600 dark:text-amber-400"
        )}
      >
        {value}
      </dd>
    </div>
  )
}

function LiveBadge({
  tone,
  ageSec,
}: {
  tone: "ok" | "warn" | "down"
  ageSec: number
}): React.JSX.Element {
  const { t } = useTranslation("monitoring")
  const variant =
    tone === "ok" ? "success" : tone === "warn" ? "warning" : "destructive"
  const label =
    tone === "ok"
      ? t("liveLabel")
      : tone === "warn"
        ? t("secondsAgoShort", { count: ageSec })
        : t("offlineLabel")

  return (
    <Badge
      variant={variant}
      className="capitalize"
      title={
        Number.isFinite(ageSec) ? t("lastSeen", { count: ageSec }) : undefined
      }
    >
      <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
      {label}
    </Badge>
  )
}

function EmptyChart({ height }: { height: number }): React.JSX.Element {
  const { t } = useTranslation("monitoring")
  return (
    <div
      role="status"
      className="flex flex-col items-center justify-center gap-1 text-center"
      style={{ height }}
    >
      <RiPulseLine
        aria-hidden="true"
        className="mb-1 size-6 text-muted-foreground"
      />
      <span className="text-sm font-medium text-foreground">
        {t("collecting")}
      </span>
      <span className="text-[13px] leading-[18px] font-medium text-muted-foreground">
        {t("collectingHint")}
      </span>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const X_STEPS = [5, 10, 15, 30, 60, 120, 300]

/** Round time ticks (multiples of 5s, 10s, 30s, 1m...), at most five. */
function computeXTicks(n: number, step: number): Array<number> {
  const span = Math.max(0, (n - 1) * step)
  const tickStep = X_STEPS.find((s) => span / s <= 4) ?? 300
  const ticks: Array<number> = []
  for (let v = 0; v <= span; v += tickStep) ticks.unshift(-v)
  return ticks
}

function formatXTick(v: number): string {
  if (v === 0) return i18n.t("monitoring:now")
  const s = Math.abs(v)
  return s % 60 === 0 ? `-${s / 60}m` : `-${s}s`
}

function formatAgo(v: number): string {
  if (v === 0) return i18n.t("monitoring:now")
  const s = Math.abs(v)
  return s < 60
    ? i18n.t("monitoring:secondsAgoChart", { count: s })
    : i18n.t("monitoring:minutesAgoChart", { count: Math.round(s / 60) })
}

/** 1-2-5 axis: round ticks covering [min, max] with breathing room. */
function niceScale(
  min: number,
  max: number
): { domain: [number, number]; ticks: Array<number>; decimals: number } {
  const span = Math.max(max - min, max * 0.2, 1)
  const mid = (min + max) / 2
  const lo = Math.max(0, mid - span / 2)
  const rough = span / 4
  const pow = 10 ** Math.floor(Math.log10(rough))
  const step = ([1, 2, 5, 10].find((m) => m * pow >= rough) ?? 10) * pow
  const start = Math.floor(lo / step) * step
  const end = Math.ceil((lo + span) / step) * step
  const ticks: Array<number> = []
  for (let v = start; v <= end + step / 2; v += step) ticks.push(v)
  return {
    domain: [start, end],
    ticks,
    decimals: step >= 1 ? 0 : step >= 0.1 ? 1 : 2,
  }
}

function formatBytes(bytes: number): string {
  if (bytes <= 0) return "0 MB"
  const mb = bytes / (1024 * 1024)
  if (mb < 1024) return `${mb.toFixed(0)} MB`
  return `${(mb / 1024).toFixed(2)} GB`
}

function formatUptime(seconds: number): string {
  if (seconds < 60) return `${seconds}s`
  const m = Math.floor(seconds / 60)
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h${m % 60 ? ` ${m % 60}m` : ""}`
  const d = Math.floor(h / 24)
  return `${d}d${h % 24 ? ` ${h % 24}h` : ""}`
}
