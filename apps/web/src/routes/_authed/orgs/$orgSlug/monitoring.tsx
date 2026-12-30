// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { Button } from "@workspace/ui/components/button"
import { createFileRoute } from "@tanstack/react-router"
import { useQueryClient } from "@tanstack/react-query"
import {
  RiAlarmWarningLine,
  RiErrorWarningLine,
  RiRadarLine,
  RiRefreshLine,
  RiSearchLine,
} from "@remixicon/react"
import { healthClass } from "@ploydok/shared"
import { cn } from "@workspace/ui/lib/utils"
import { Input } from "@workspace/ui/components/input"
import { Badge } from "@workspace/ui/components/badge"
import { useTranslation } from "react-i18next"
import { createPageHead } from "../../../../lib/page-metadata"
import {
  useOrgMonitoring,
  useOrgMonitoringEvents,
  usePingOrgContainer,
} from "../../../../lib/org-monitoring"
import { ResourceCard } from "../../../../components/monitoring/ResourceCard"
import { SystemHealthCard } from "../../../../components/monitoring/SystemHealthCard"
import { HostHealthCard } from "../../../../components/monitoring/HostHealthCard"
import { CARD } from "../../../../components/monitoring/surface"
import { Segmented } from "../../../../components/dashboard/WorkspaceInsights"
import { ShellPage } from "../../../../components/layout/AppShell"
import { useCurrentOrganizationSlug } from "../../../../lib/organizations"
import type {
  ContainerKind,
  ContainerSnapshot,
  HealthClass,
  MonitoringOverview,
} from "@ploydok/shared"

export const Route = createFileRoute("/_authed/orgs/$orgSlug/monitoring")({
  head: createPageHead("monitoring"),
  component: OrgMonitoringPage,
})

const RING_SIZE = 60

function appendRing(buf: Array<number>, value: number): Array<number> {
  const next = [...buf, value]
  return next.length > RING_SIZE ? next.slice(next.length - RING_SIZE) : next
}

type RingMap = Map<string, { cpu: Array<number>; mem: Array<number> }>

type KindFilter = "all" | ContainerKind | "unknown"
type HealthFilter = "all" | HealthClass

function OrgMonitoringPage(): React.JSX.Element {
  const { t } = useTranslation("monitoring")
  const orgSlug = useCurrentOrganizationSlug()
  const { data, isLoading, error, isFetching, refetch } = useOrgMonitoring(
    orgSlug ?? ""
  )
  const queryClient = useQueryClient()
  const ping = usePingOrgContainer(orgSlug ?? "")

  const ringsRef = React.useRef<RingMap>(new Map())
  const [, forceRender] = React.useReducer((n: number) => n + 1, 0)

  const [query, setQuery] = React.useState("")
  const [kindFilter, setKindFilter] = React.useState<KindFilter>("all")
  const [healthFilter, setHealthFilter] = React.useState<HealthFilter>("all")

  React.useEffect(() => {
    if (!data) return
    for (const snap of data.containers) {
      const prev = ringsRef.current.get(snap.id) ?? { cpu: [], mem: [] }
      ringsRef.current.set(snap.id, {
        cpu: appendRing(prev.cpu, snap.cpu_pct),
        mem: appendRing(prev.mem, snap.mem_bytes),
      })
    }
  }, [data])

  const handleHealthEvent = React.useCallback(
    (snap: ContainerSnapshot) => {
      const prev = ringsRef.current.get(snap.id) ?? { cpu: [], mem: [] }
      ringsRef.current.set(snap.id, {
        cpu: appendRing(prev.cpu, snap.cpu_pct),
        mem: appendRing(prev.mem, snap.mem_bytes),
      })
      queryClient.setQueryData<MonitoringOverview>(
        ["org-monitoring", "overview", orgSlug],
        (old) => {
          if (!old) return old
          return {
            ...old,
            containers: old.containers.map((c) =>
              c.id === snap.id ? snap : c
            ),
          }
        }
      )
      forceRender()
    },
    [queryClient, orgSlug]
  )

  useOrgMonitoringEvents(handleHealthEvent)

  const containers = data?.containers ?? []

  const stats = React.useMemo(() => {
    let cpuSum = 0
    let memSum = 0
    let memLimitSum = 0
    let healthy = 0
    let warn = 0
    let down = 0
    for (const c of containers) {
      cpuSum += c.cpu_pct
      memSum += c.mem_bytes
      memLimitSum += c.mem_limit_bytes
      const cls = healthClass(c)
      if (cls === "healthy") healthy++
      else if (cls === "warn") warn++
      else down++
    }
    return {
      total: containers.length,
      healthy,
      warn,
      down,
      cpuSum,
      memSum,
      memLimitSum,
    }
  }, [containers])

  const filtered = React.useMemo(() => {
    const q = query.trim().toLowerCase()
    return containers.filter((c) => {
      if (
        q &&
        !c.name.toLowerCase().includes(q) &&
        !c.image.toLowerCase().includes(q)
      ) {
        return false
      }
      if (kindFilter !== "all") {
        const kind = c.kind ?? "unknown"
        if (kind !== kindFilter) return false
      }
      if (healthFilter !== "all" && healthClass(c) !== healthFilter) {
        return false
      }
      return true
    })
  }, [containers, query, kindFilter, healthFilter])

  const now = Date.now()
  const generatedAt = data?.generated_at ?? 0
  const ageSec = generatedAt ? Math.floor((now - generatedAt) / 1000) : null
  const liveStatus: "live" | "stale" | "offline" =
    !generatedAt || ageSec === null
      ? "offline"
      : ageSec <= 10
        ? "live"
        : "stale"

  const liveTone = {
    live: "success",
    stale: "warning",
    offline: "destructive",
  }[liveStatus] as "success" | "warning" | "destructive"
  const ageLabel =
    ageSec === null
      ? t("noSignal")
      : ageSec < 2
        ? t("justNow")
        : t("secondsAgo", { count: ageSec })
  const healthHint =
    stats.total === 0
      ? undefined
      : stats.down > 0 || stats.warn > 0
        ? [
            stats.down > 0 ? t("fleetDownCount", { count: stats.down }) : null,
            stats.warn > 0
              ? t("fleetDegradedCount", { count: stats.warn })
              : null,
          ]
            .filter(Boolean)
            .join(" · ")
        : t("fleetHealthAll")

  return (
    <ShellPage
      title={t("title")}
      description={t("orgDescription")}
      eyebrow={t("workspace:eyebrow")}
      actions={
        <>
          {isLoading ? (
            <div
              aria-hidden="true"
              className="h-6 w-24 rounded-full skeleton-surface"
            />
          ) : (
            <Badge variant={liveTone} role="status">
              {t(liveStatus)} · {ageLabel}
            </Badge>
          )}
          <Button
            type="button"
            variant="outline"
            onClick={() => void refetch()}
            loading={isFetching}
          >
            <RiRefreshLine />
            {t("common:refresh")}
          </Button>
        </>
      }
    >
      {data?.error ? (
        <InlineAlert
          tone="warning"
          icon={RiAlarmWarningLine}
          code={data.error.code}
          message={data.error.message}
        />
      ) : null}

      {error ? (
        <InlineAlert
          tone="destructive"
          icon={RiErrorWarningLine}
          code="fetch_failed"
          message={t("loadFailed", { message: error.message })}
        />
      ) : null}

      <SystemHealthCard />
      <HostHealthCard />

      <section aria-labelledby="runtimes-heading" className="space-y-4">
        <RuntimesHeader
          query={query}
          onQueryChange={setQuery}
          kind={kindFilter}
          onKindChange={setKindFilter}
          health={healthFilter}
          onHealthChange={setHealthFilter}
          stats={stats}
          healthHint={healthHint}
          loading={isLoading}
        />

        {isLoading ? (
          <SkeletonGrid />
        ) : containers.length === 0 ? (
          <EmptyPanel
            icon={RiRadarLine}
            title={t("noResources")}
            hint={t("noResourcesHint")}
          />
        ) : filtered.length === 0 ? (
          <EmptyPanel
            icon={RiSearchLine}
            title={t("noMatch")}
            hint={t("noMatchHint")}
            action={
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  setQuery("")
                  setKindFilter("all")
                  setHealthFilter("all")
                }}
              >
                {t("resetFilters")}
              </Button>
            }
          />
        ) : (
          <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
            {filtered.map((snap) => {
              const rings = ringsRef.current.get(snap.id) ?? {
                cpu: [],
                mem: [],
              }
              return (
                <ResourceCard
                  key={snap.id}
                  snapshot={snap}
                  cpuHistory={rings.cpu}
                  memHistory={rings.mem}
                  onPing={
                    snap.last_ping_ms !== undefined
                      ? () =>
                          ping.mutate({
                            id: snap.id,
                            path: "/",
                            port: 80,
                          })
                      : undefined
                  }
                  pinging={ping.isPending}
                />
              )
            })}
          </div>
        )}
      </section>
    </ShellPage>
  )
}

// ---------------------------------------------------------------------------
// Filter bar
// ---------------------------------------------------------------------------

interface RuntimesHeaderProps {
  query: string
  onQueryChange: (v: string) => void
  kind: KindFilter
  onKindChange: (v: KindFilter) => void
  health: HealthFilter
  onHealthChange: (v: HealthFilter) => void
  stats: {
    total: number
    healthy: number
    warn: number
    down: number
    cpuSum: number
    memSum: number
    memLimitSum: number
  }
  healthHint?: string
  loading: boolean
}

function withCount(label: string, count: number): React.ReactNode {
  return (
    <>
      {label}
      <span className="ml-1.5 font-normal text-muted-foreground tabular-nums">
        {count}
      </span>
    </>
  )
}

function RuntimesHeader({
  query,
  onQueryChange,
  kind,
  onKindChange,
  health,
  onHealthChange,
  stats,
  healthHint,
  loading,
}: RuntimesHeaderProps): React.JSX.Element {
  const { t } = useTranslation("monitoring")
  const hasRuntimes = stats.total > 0
  return (
    <div className={cn(CARD, "gap-3")}>
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2">
        <div className="flex min-w-0 items-center gap-2">
          <h2
            id="runtimes-heading"
            className="text-base font-medium text-foreground"
          >
            {t("runtimes")}
          </h2>
          {healthHint ? (
            <Badge
              variant={
                stats.down > 0
                  ? "destructive"
                  : stats.warn > 0
                    ? "warning"
                    : "success"
              }
            >
              {healthHint}
            </Badge>
          ) : null}
        </div>
        {hasRuntimes ? (
          <dl className="flex flex-wrap items-baseline gap-x-5 gap-y-1 text-[13px] leading-[18px] font-medium">
            <div
              className="flex items-baseline gap-1.5"
              title={t("fleetCpuHint")}
            >
              <dt className="text-muted-foreground">{t("cpu")}</dt>
              <dd className="text-foreground tabular-nums">
                {stats.cpuSum.toFixed(1)}%
              </dd>
            </div>
            <div className="flex items-baseline gap-1.5">
              <dt className="text-muted-foreground">{t("fleetMemory")}</dt>
              <dd className="tabular-nums">
                <span className="text-foreground">
                  {formatBytes(stats.memSum)}
                </span>{" "}
                <span className="text-muted-foreground">
                  {t("ofLimit", { limit: formatBytes(stats.memLimitSum) })}
                </span>
              </dd>
            </div>
          </dl>
        ) : loading ? (
          <div
            aria-hidden="true"
            className="h-[18px] w-56 max-w-full rounded skeleton-surface"
          />
        ) : null}
      </div>
      {loading ? (
        <div
          aria-hidden="true"
          className="h-9 w-full rounded-[10px] skeleton-surface"
        />
      ) : hasRuntimes ? (
        <RuntimeFilters
          query={query}
          onQueryChange={onQueryChange}
          kind={kind}
          onKindChange={onKindChange}
          health={health}
          onHealthChange={onHealthChange}
          stats={stats}
        />
      ) : null}
    </div>
  )
}

function RuntimeFilters({
  query,
  onQueryChange,
  kind,
  onKindChange,
  health,
  onHealthChange,
  stats,
}: Omit<RuntimesHeaderProps, "healthHint" | "loading">): React.JSX.Element {
  const { t } = useTranslation("monitoring")
  return (
    <div className="flex flex-wrap items-center gap-2">
      <div className="max-w-full overflow-x-auto">
        <Segmented<KindFilter>
          label={t("kind")}
          value={kind}
          onChange={onKindChange}
          options={[
            { value: "all", label: withCount(t("all"), stats.total) },
            { value: "app", label: t("app") },
            { value: "database", label: t("database") },
            { value: "infra", label: t("infra") },
            { value: "agent", label: t("agent") },
          ]}
        />
      </div>
      <div className="max-w-full overflow-x-auto">
        <Segmented<HealthFilter>
          label={t("health")}
          value={health}
          onChange={onHealthChange}
          options={[
            { value: "all", label: t("all") },
            { value: "healthy", label: withCount(t("healthy"), stats.healthy) },
            { value: "warn", label: withCount(t("degraded"), stats.warn) },
            { value: "down", label: withCount(t("down"), stats.down) },
          ]}
        />
      </div>
      <div className="relative w-full sm:ml-auto sm:w-64">
        <RiSearchLine
          aria-hidden="true"
          className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
        />
        <Input
          type="search"
          name="runtime-filter"
          autoComplete="off"
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          placeholder={t("filterPlaceholder")}
          className="pl-8"
          aria-label={t("filter")}
        />
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Inline alert
// ---------------------------------------------------------------------------

function InlineAlert({
  tone,
  icon: Icon,
  code,
  message,
}: {
  tone: "warning" | "destructive"
  icon: React.ComponentType<{ className?: string }>
  code: string
  message: string
}): React.JSX.Element {
  return (
    <div
      role="alert"
      className={cn(
        "flex items-start gap-2 rounded-lg border px-4 py-3 text-sm",
        tone === "warning"
          ? "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300"
          : "border-destructive/30 bg-destructive/10 text-destructive"
      )}
    >
      <Icon className="mt-0.5 size-4 shrink-0" />
      <div className="min-w-0 space-y-0.5">
        <p className="font-mono text-xs opacity-80">{code}</p>
        <p className="break-words">{message}</p>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Skeleton + Empty
// ---------------------------------------------------------------------------

function SkeletonGrid(): React.JSX.Element {
  return (
    <div aria-busy="true" className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
      {Array.from({ length: 3 }).map((_, i) => (
        <div key={i} className={cn(CARD, "gap-3")}>
          <div className="flex items-center gap-2">
            <div className="flex-1 space-y-1.5">
              <div className="h-5 w-24 skeleton-surface rounded" />
              <div className="h-4 w-40 skeleton-surface rounded" />
            </div>
            <div className="size-8 skeleton-surface rounded-[10px]" />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div className="h-24 skeleton-surface rounded-[10px]" />
            <div className="h-24 skeleton-surface rounded-[10px]" />
          </div>
          <div className="h-4 skeleton-surface rounded" />
        </div>
      ))}
    </div>
  )
}

function EmptyPanel({
  icon: Icon,
  title,
  hint,
  action,
}: {
  icon: React.ComponentType<{ className?: string }>
  title: string
  hint: string
  action?: React.ReactNode
}): React.JSX.Element {
  return (
    <div className={cn(CARD, "items-center gap-3 px-6 py-16 text-center")}>
      <div className="flex size-12 items-center justify-center rounded-[10px] bg-panel-inset text-muted-foreground shadow-[0_1px_1px_0_#0000000d] dark:shadow-[0_1px_1px_0_#00000024]">
        <Icon className="size-6" />
      </div>
      <div className="space-y-1">
        <p className="text-sm font-medium text-foreground">{title}</p>
        <p className="max-w-sm text-[13px] leading-[18px] font-medium text-muted-foreground">
          {hint}
        </p>
      </div>
      {action}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Utils
// ---------------------------------------------------------------------------

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  if (bytes < 1024 * 1024 * 1024)
    return `${(bytes / (1024 * 1024)).toFixed(0)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`
}
