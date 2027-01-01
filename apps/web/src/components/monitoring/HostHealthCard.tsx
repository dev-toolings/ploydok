// SPDX-License-Identifier: AGPL-3.0-only
import {
  RiCpuLine,
  RiHardDriveLine,
  RiPulseLine,
  RiServerLine,
} from "@remixicon/react"
import { Badge } from "@workspace/ui/components/badge"
import { Button } from "@workspace/ui/components/button"
import { cn } from "@workspace/ui/lib/utils"
import { Link, useParams } from "@tanstack/react-router"
import { useTranslation } from "react-i18next"
import { useHostStats } from "../../lib/host-stats"
import { useSessionMe } from "../../lib/auth"
import { CARD, TILE, hostUsage } from "./surface"
import { DiskDetailsDialog, MemoryDetailsDialog } from "./UsageDetailsDialog"
import { useHostReadings } from "./useHostReadings"
import type * as React from "react"
import type { HostStats } from "../../lib/host-stats"

function formatBytes(b: number): string {
  if (b < 1024) return `${b} B`
  if (b < 1024 ** 2) return `${(b / 1024).toFixed(0)} KB`
  if (b < 1024 ** 3) return `${(b / 1024 ** 2).toFixed(0)} MB`
  if (b < 1024 ** 4) return `${(b / 1024 ** 3).toFixed(1)} GB`
  return `${(b / 1024 ** 4).toFixed(2)} TB`
}

function formatUptime(secs: number): string {
  const d = Math.floor(secs / 86_400)
  const h = Math.floor((secs % 86_400) / 3600)
  const m = Math.floor((secs % 3600) / 60)
  if (d > 0) return `${d}d ${h}h`
  if (h > 0) return `${h}h ${m}m`
  return `${m}m`
}

export function HostHealthCard(): React.JSX.Element {
  const { t } = useTranslation("monitoring")
  const { data, isLoading, error } = useHostStats()

  if (isLoading) {
    return (
      <div aria-busy="true" className={cn(CARD, "gap-3")}>
        <div className="h-5 w-32 skeleton-surface rounded" />
        <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
          {Array.from({ length: 4 }).map((_, i) => (
            <div key={i} className="h-28 skeleton-surface rounded-[10px]" />
          ))}
        </div>
      </div>
    )
  }

  if (error || !data) {
    return (
      <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm">
        <p className="font-mono text-xs text-amber-700 dark:text-amber-300">
          host_stats_unavailable
        </p>
        <p className="mt-1 text-muted-foreground">
          {error?.message ?? t("host.unavailable")}
        </p>
      </div>
    )
  }

  return <HostHealthBody data={data} />
}

function HostHealthBody({ data }: { data: HostStats }): React.JSX.Element {
  const { t } = useTranslation("monitoring")
  const { cpu, memory, disk, updated } = useHostReadings(data)!
  const loadPerCpu =
    data.cpu_count > 0 ? data.load_1 / data.cpu_count : data.load_1
  const inodesPct =
    data.inodes_total > 0 ? (data.inodes_used / data.inodes_total) * 100 : 0

  const { orgSlug } = useParams({ strict: false })
  // The details name the applications of every workspace.
  const admin = useSessionMe()?.is_instance_admin === true
  // Every bar shares the same scale: orange from 75%, red from 90%. A full
  // load bar is the load per CPU at which the server raises an alert.
  const loadLimit = data.thresholds.load_warn_per_cpu
  const load = hostUsage(loadLimit > 0 ? (loadPerCpu / loadLimit) * 100 : 0)
  const gpu = hostUsage(data.gpu_utilization_pct)
  const hasAlerts = data.alerts.length > 0

  return (
    <section aria-label={t("host.section")} className={cn(CARD, "gap-3")}>
      <header className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="text-sm font-medium text-muted-foreground">
            {t("host.vps")} · {updated}
          </span>
          <p className="text-base font-medium text-foreground">
            {t("host.serverHealth")}
            <span className="ml-2 text-[13px] font-medium text-muted-foreground">
              {t("host.uptime", { value: formatUptime(data.uptime_seconds) })}
            </span>
          </p>
        </div>
        <Badge variant={hasAlerts ? "destructive" : "success"}>
          {hasAlerts
            ? t("host.alerts", { count: data.alerts.length })
            : t("healthy")}
        </Badge>
      </header>

      <dl className="grid grid-cols-2 gap-2 lg:grid-cols-4">
        <Cell
          icon={RiCpuLine}
          label={t("host.cpu")}
          value={cpu.usage?.label ?? t("common:unavailable")}
          sub={cpu.hint}
          accent={cpu.usage?.text}
          fill={cpu.usage?.percent}
          fillClassName={cpu.usage?.bar}
        />
        <Cell
          icon={RiServerLine}
          label={t("host.memory")}
          value={memory.usage?.label ?? t("common:unavailable")}
          sub={memory.hint}
          note={[memory.available, memory.configured].filter(Boolean).join(" · ")}
          detail={memory.split}
          action={admin ? <MemoryDetailsDialog /> : undefined}
          accent={memory.usage?.text}
          fill={memory.usage?.percent}
          fillClassName={memory.usage?.bar}
        />
        <Cell
          icon={RiHardDriveLine}
          label={t("host.diskRoot")}
          value={disk.usage?.label ?? t("common:unavailable")}
          sub={`${disk.hint} · ${t("host.inodes", { pct: inodesPct.toFixed(0) })}`}
          note={[disk.available, disk.configured].filter(Boolean).join(" · ")}
          action={
            admin ? (
              <DiskDetailsDialog
                footer={
                  orgSlug ? (
                    <Button asChild variant="outline">
                      <Link to="/orgs/$orgSlug/disk" params={{ orgSlug }}>
                        {t("usageDetails.openDisk")}
                      </Link>
                    </Button>
                  ) : undefined
                }
              />
            ) : undefined
          }
          accent={disk.usage?.text}
          fill={disk.usage?.percent}
          fillClassName={disk.usage?.bar}
        />
        <Cell
          icon={RiPulseLine}
          label={t("host.loadAvg")}
          value={data.load_1.toFixed(2)}
          sub={`5m ${data.load_5.toFixed(2)} · 15m ${data.load_15.toFixed(2)} · ${loadPerCpu.toFixed(2)}/cpu`}
          accent={load.text}
          fill={load.percent}
          fillClassName={load.bar}
        />
        {data.gpu_count > 0 ? (
          <Cell
            icon={RiCpuLine}
            label={t("host.gpu")}
            value={`${data.gpu_utilization_pct.toFixed(0)}%`}
            sub={`${formatBytes(data.gpu_mem_used_bytes)} / ${formatBytes(data.gpu_mem_total_bytes)}${data.gpu_name ? ` · ${data.gpu_name}` : ""}${data.gpu_count > 1 ? ` · ${data.gpu_count} GPUs` : ""}`}
            accent={gpu.text}
            fill={gpu.percent}
            fillClassName={gpu.bar}
          />
        ) : null}
      </dl>

      {hasAlerts ? (
        <p
          role="status"
          className="rounded-[10px] bg-neg-100 px-3 py-2 font-mono text-xs text-neg-700 dark:bg-[#4d0218]/60 dark:text-[#ff637e]"
        >
          {data.alerts.join(" · ")}
        </p>
      ) : null}

      {data.error ? (
        <p className="rounded-[10px] bg-warn-100 px-3 py-2 text-xs text-warn-700 dark:bg-[#432004]/60 dark:text-[#fdc700]">
          {t("host.partial", { error: data.error })}
        </p>
      ) : null}
    </section>
  )
}

function Cell({
  icon: Icon,
  label,
  value,
  sub,
  note,
  detail,
  action,
  accent,
  fill,
  fillClassName,
}: {
  icon: React.ComponentType<{ className?: string }>
  label: string
  value: string
  sub?: string
  note?: string
  detail?: string
  action?: React.ReactNode
  accent?: string
  fill?: number
  fillClassName?: string
}): React.JSX.Element {
  const clamped =
    fill === undefined ? undefined : Math.min(100, Math.max(0, fill))
  return (
    <div className={cn(TILE, "gap-0.5")}>
      <dt className="flex min-h-7 items-center gap-1.5 text-[13px] leading-[18px] font-medium text-muted-foreground">
        <Icon className="size-4 shrink-0" />
        <span className="min-w-0 truncate">{label}</span>
        {action}
      </dt>
      <dd
        className={cn(
          "text-2xl leading-[34px] font-medium text-foreground tabular-nums",
          accent
        )}
      >
        {value}
      </dd>
      {sub ? (
        <p className="text-[13px] leading-[18px] font-medium text-muted-foreground">
          {sub}
        </p>
      ) : null}
      {note ? (
        <p className="text-[11px] leading-4 text-muted-foreground">
          {note}
        </p>
      ) : null}
      {detail ? (
        <p className="text-[11px] leading-4 text-muted-foreground">{detail}</p>
      ) : null}
      {clamped !== undefined ? (
        // At the bottom of the tile, so that the bars of a row line up
        // whatever the number of text lines above them.
        <div className="mt-auto pt-2">
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#ebebeb] dark:bg-neutral-800">
            <div
              className={cn(
                "h-full rounded-full transition-[width] duration-500 ease-out motion-reduce:transition-none",
                fillClassName
              )}
              style={{ width: `${clamped}%` }}
            />
          </div>
        </div>
      ) : null}
    </div>
  )
}
