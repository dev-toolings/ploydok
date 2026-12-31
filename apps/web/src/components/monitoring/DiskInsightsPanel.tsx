// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import { useTranslation } from "react-i18next"
import { Area, AreaChart, CartesianGrid, XAxis, YAxis } from "recharts"
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
} from "@workspace/ui/components/chart"
import { Badge } from "@workspace/ui/components/badge"
import { Button } from "@workspace/ui/components/button"
import { Skeleton } from "@workspace/ui/components/skeleton"
import { TableFrame } from "@workspace/ui/components/table-frame"
import { cn } from "@workspace/ui/lib/utils"
import { getDiskInsights } from "../../lib/disk"
import { Segmented } from "../dashboard/WorkspaceInsights"
import { ScrollToTop } from "../layout/ScrollToTop"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "../i18n/dialog"
import type { DiskJobStatus, DiskUsageResponse } from "@ploydok/shared"

const KIND_KEYS = {
  images: "images",
  containers: "containers",
  volumes: "volumes",
  build_cache: "buildCache",
} as const

export function formatDiskBytes(value: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"]
  const index =
    value === 0 ? 0 : Math.min(Math.floor(Math.log2(Math.abs(value)) / 10), 4)
  return `${(value / 1024 ** index).toFixed(index ? 1 : 0)} ${units[index]}`
}

/** Bytes a finished cleanup job freed, null when it recorded none. */
export function reclaimedBytes(job: DiskJobStatus | undefined): number | null {
  const result = job?.result
  if (!result) return null
  if ("spaceReclaimedBytes" in result) return result.spaceReclaimedBytes
  if ("bytesFreed" in result) return result.bytesFreed
  if ("imagesSpaceReclaimedBytes" in result)
    return (
      result.imagesSpaceReclaimedBytes +
      result.builderCacheSpaceReclaimedBytes +
      result.localCacheSpaceReclaimedBytes
    )
  if ("docker" in result && result.docker["status"] !== "skipped_active_builds")
    return [
      result.docker["imagesSpaceReclaimedBytes"],
      result.docker["builderCacheSpaceReclaimedBytes"],
      result.localCaches["removedBytes"],
      result.registry?.["freedBytes"],
    ].reduce<number>((sum, bytes) => sum + Number(bytes ?? 0), 0)
  return null
}

/** Hourly host measurements and the trend derived from them. */
export function useDiskInsights() {
  return useQuery({
    queryKey: ["admin", "disk", "insights"],
    queryFn: getDiskInsights,
    staleTime: 60_000,
    refetchInterval: 60_000,
  })
}

type Range = "24h" | "7d" | "30d"

const RANGE_MS: Record<Range, number> = {
  "24h": 86_400_000,
  "7d": 7 * 86_400_000,
  "30d": 30 * 86_400_000,
}

const GIB = 1024 ** 3
const TICK_STEPS_GIB = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000]

/**
 * Round GiB bounds around the measurements, so the curve uses the height of
 * the chart instead of hugging the top of a 0-based axis.
 */
function usageScale(values: Array<number>): {
  domain: [number, number]
  ticks: Array<number>
} {
  const min = Math.min(...values)
  const max = Math.max(...values)
  const step =
    (TICK_STEPS_GIB.find(
      (gib) => Math.ceil(max / (gib * GIB)) - Math.floor(min / (gib * GIB)) <= 5
    ) ?? 1000) * GIB
  const low = Math.floor(min / step) * step
  const high = Math.max(Math.ceil(max / step) * step, low + step)
  const ticks: Array<number> = []
  for (let tick = low; tick <= high; tick += step) ticks.push(tick)
  return { domain: [low, high], ticks }
}

// Docker names an anonymous volume with a 64-character hash.
function consumerLabel(name: string): string {
  return /^[0-9a-f]{64}$/.test(name) ? `${name.slice(0, 12)}…` : name
}

const PANEL = "flex min-w-0 flex-col rounded-2xl bg-panel p-4"
const BAR_TRACK =
  "h-1.5 w-full overflow-hidden rounded-full bg-[#ebebeb] dark:bg-neutral-800"

const TOP_COUNT = 5

type Consumers = DiskUsageResponse["topConsumers"]

/** Ranked rows; the agent sends consumers sorted from largest to smallest. */
function ConsumerList({
  consumers,
  className,
}: {
  consumers: Consumers
  className?: string
}): React.JSX.Element {
  const { t } = useTranslation("monitoring")
  const largest = consumers[0]?.sizeBytes ?? 0
  return (
    <ol className={cn("flex flex-col gap-3", className)}>
      {consumers.map((consumer, index) => (
        <li key={`${consumer.kind}:${consumer.name}`} className="min-w-0">
          <div className="flex min-w-0 items-center gap-2">
            <span
              className={cn(
                "shrink-0 text-xs text-muted-foreground tabular-nums",
                consumers.length > 99 ? "w-7" : "w-4"
              )}
            >
              {index + 1}
            </span>
            <span
              className="min-w-0 truncate font-mono text-xs text-foreground"
              title={consumer.name}
            >
              {consumerLabel(consumer.name)}
            </span>
            <Badge variant="secondary" className="shrink-0">
              {t(`adminDisk.${KIND_KEYS[consumer.kind]}`)}
            </Badge>
            <span className="ml-auto shrink-0 pl-2 text-sm font-medium text-foreground tabular-nums">
              {formatDiskBytes(consumer.sizeBytes)}
            </span>
          </div>
          <div className={`${BAR_TRACK} mt-2`}>
            <div
              className="h-full rounded-full bg-viz-400"
              style={{
                width: `${largest > 0 ? Math.max((consumer.sizeBytes / largest) * 100, 2) : 0}%`,
              }}
            />
          </div>
        </li>
      ))}
    </ol>
  )
}

function AllConsumersDialog({
  consumers,
}: {
  consumers: Consumers
}): React.JSX.Element {
  const { t } = useTranslation("monitoring")
  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button variant="outline" size="sm" className="shrink-0">
          {t("adminDisk.kpi.viewAll")}
        </Button>
      </DialogTrigger>
      <DialogContent className="flex max-h-[calc(100dvh-2rem)] flex-col sm:max-w-3xl">
        <DialogHeader className="pr-8">
          <DialogTitle>
            {t("adminDisk.kpi.allTitle", { total: consumers.length })}
          </DialogTitle>
          <DialogDescription>{t("adminDisk.kpi.topHint")}</DialogDescription>
        </DialogHeader>
        <div className="-mx-4 -mb-4 scrollbar-thin min-h-0 flex-1 overflow-y-auto overscroll-contain border-t p-4">
          <ConsumerList consumers={consumers} />
          <ScrollToTop />
        </div>
      </DialogContent>
    </Dialog>
  )
}

export function DiskInsightsPanel({
  usage,
  usageLoading,
}: {
  usage: DiskUsageResponse | undefined
  usageLoading: boolean
}): React.JSX.Element {
  const { t, i18n } = useTranslation("monitoring")
  const { data, isLoading, error } = useDiskInsights()
  const [range, setRange] = React.useState<Range>("7d")
  const history = data?.history ?? []
  const visible = React.useMemo(() => {
    const since = Date.now() - RANGE_MS[range]
    return history.filter((point) => Date.parse(point.measuredAt) >= since)
  }, [history, range])
  const chartData = React.useMemo(
    () =>
      visible.flatMap((point, index) => {
        const at = Date.parse(point.measuredAt)
        const previous = visible[index - 1]
        const gap =
          index > 0 && at - Date.parse(previous.measuredAt) > 2 * 3_600_000
        const row = { at, usedBytes: point.usedBytes }
        return gap ? [{ at: at - 1, usedBytes: null }, row] : [row]
      }),
    [visible]
  )
  const scale = React.useMemo(
    () =>
      visible.length > 0
        ? usageScale(visible.map((point) => point.usedBytes))
        : null,
    [visible]
  )
  const first = visible.at(0)
  const last = visible.at(-1)
  const spanMs =
    first && last
      ? Date.parse(last.measuredAt) - Date.parse(first.measuredAt)
      : 0
  const formatTick = (value: number) =>
    new Date(value).toLocaleString(
      i18n.resolvedLanguage,
      spanMs <= 2 * 86_400_000
        ? { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }
        : { day: "numeric", month: "short" }
    )
  const change = first && last ? last.usedBytes - first.usedBytes : null
  const noConsumers =
    usage?.cleanupReclaimableBytes != null && usage.topConsumers.length === 0
  const config = {
    usedBytes: { label: t("adminDisk.kpi.used"), color: "var(--primary)" },
  }

  return (
    <section
      className="grid min-w-0 grid-cols-1 gap-4 xl:grid-cols-2"
      aria-label={t("adminDisk.kpi.title")}
    >
      <div className={PANEL}>
        <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
          <div className="min-w-0">
            <h2 className="text-base font-medium text-foreground">
              {t("adminDisk.kpi.historyTitle")}
            </h2>
            <p className="mt-0.5 text-[13px] leading-[18px] text-muted-foreground">
              {t("adminDisk.kpi.historyHint")}
            </p>
          </div>
          <Segmented<Range>
            label={t("adminDisk.kpi.rangeLabel")}
            value={range}
            onChange={setRange}
            options={[
              { value: "24h", label: t("adminDisk.kpi.range24h") },
              { value: "7d", label: t("adminDisk.kpi.range7d") },
              { value: "30d", label: t("adminDisk.kpi.range30d") },
            ]}
          />
        </div>

        {last && change !== null && visible.length >= 2 ? (
          <p className="mt-3 flex flex-wrap items-baseline gap-x-2 text-[13px] leading-[18px] font-medium text-muted-foreground">
            <span className="text-2xl leading-[34px] text-foreground tabular-nums">
              {formatDiskBytes(last.usedBytes)}
            </span>
            {t("adminDisk.kpi.changeOverRange", {
              delta: `${change > 0 ? "+" : ""}${formatDiskBytes(change)}`,
            })}
          </p>
        ) : null}

        {visible.length >= 2 && scale ? (
          <ChartContainer
            config={config}
            className="mt-2 aspect-auto h-60 w-full"
          >
            <AreaChart
              accessibilityLayer
              data={chartData}
              margin={{ top: 8, right: 12, left: 0, bottom: 0 }}
            >
              <CartesianGrid vertical={false} strokeDasharray="3 3" />
              <XAxis
                dataKey="at"
                type="number"
                domain={["dataMin", "dataMax"]}
                tickFormatter={formatTick}
                minTickGap={56}
                tickLine={false}
                axisLine={false}
              />
              <YAxis
                domain={scale.domain}
                ticks={scale.ticks}
                tickFormatter={(value: number) =>
                  `${Math.round(value / GIB)} GB`
                }
                width={64}
                tickLine={false}
                axisLine={false}
              />
              <ChartTooltip
                content={
                  <ChartTooltipContent
                    labelFormatter={(_, payload) =>
                      payload[0]?.payload?.at
                        ? new Date(
                            payload[0].payload.at as number
                          ).toLocaleString(i18n.resolvedLanguage)
                        : ""
                    }
                    formatter={(value) => (
                      <span className="font-sans tabular-nums">
                        {formatDiskBytes(Number(value))}
                      </span>
                    )}
                  />
                }
              />
              <Area
                type="monotone"
                dataKey="usedBytes"
                stroke="var(--color-usedBytes)"
                strokeWidth={2}
                fill="var(--color-usedBytes)"
                fillOpacity={0.12}
                // An hour with no neighbour would be invisible as a line.
                dot={
                  visible.length <= 60
                    ? { r: 2.5, strokeWidth: 0, fill: "var(--color-usedBytes)" }
                    : false
                }
                connectNulls={false}
                isAnimationActive={false}
              />
            </AreaChart>
          </ChartContainer>
        ) : isLoading ? (
          <div aria-busy="true" className="mt-3">
            <Skeleton className="h-60 w-full" />
          </div>
        ) : (
          <p className="flex min-h-60 items-center justify-center text-center text-sm text-muted-foreground">
            {error
              ? t("adminDisk.kpi.historyFailed")
              : t("adminDisk.kpi.collecting", { count: visible.length })}
          </p>
        )}
        <details className="mt-3 text-xs">
          <summary className="cursor-pointer rounded font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
            {t("adminDisk.kpi.viewMeasurements")}
          </summary>
          <TableFrame className="mt-2 max-h-48 overflow-auto px-3">
            <table className="w-full text-left">
              <thead>
                <tr>
                  <th scope="col" className="py-2 font-medium">
                    {t("adminDisk.kpi.measuredAt")}
                  </th>
                  <th scope="col" className="py-2 font-medium">
                    {t("adminDisk.kpi.used")}
                  </th>
                </tr>
              </thead>
              <tbody>
                {visible.length === 0 ? (
                  <tr>
                    <td colSpan={2} className="py-3 text-muted-foreground">
                      {t(
                        isLoading
                          ? "common:loading"
                          : error
                            ? "adminDisk.kpi.historyFailed"
                            : "adminDisk.kpi.noMeasurements"
                      )}
                    </td>
                  </tr>
                ) : null}
                {visible.map((sample) => (
                  <tr key={sample.measuredAt}>
                    <td className="py-1">
                      {new Date(sample.measuredAt).toLocaleString(
                        i18n.resolvedLanguage
                      )}
                    </td>
                    <td className="py-1 tabular-nums">
                      {formatDiskBytes(sample.usedBytes)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableFrame>
        </details>
      </div>

      <div className={PANEL}>
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-base font-medium text-foreground">
            {t("adminDisk.kpi.topTitle")}
          </h2>
          {usage && usage.topConsumers.length > TOP_COUNT ? (
            <AllConsumersDialog consumers={usage.topConsumers} />
          ) : null}
        </div>
        <p className="mt-0.5 text-[13px] leading-[18px] text-muted-foreground">
          {t("adminDisk.kpi.topHint")}
        </p>
        {usage && usage.topConsumers.length > 0 ? (
          <ConsumerList
            consumers={usage.topConsumers.slice(0, TOP_COUNT)}
            className="mt-3 flex-1 justify-between"
          />
        ) : usageLoading ? (
          <div aria-busy="true" className="mt-3 space-y-5">
            {[0, 1, 2, 3, 4].map((row) => (
              <div key={row} className="space-y-2">
                <Skeleton className="h-5 w-2/3" />
                <Skeleton className="h-1.5 w-full rounded-full" />
              </div>
            ))}
          </div>
        ) : (
          <p className="mt-6 text-sm text-muted-foreground">
            {t(
              usage?.stale
                ? "adminDisk.measuring"
                : noConsumers
                  ? "adminDisk.kpi.noConsumers"
                  : "adminDisk.kpi.topPending"
            )}
          </p>
        )}
      </div>
    </section>
  )
}
