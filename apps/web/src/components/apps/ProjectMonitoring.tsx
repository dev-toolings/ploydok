// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { Link } from "@tanstack/react-router"
import { useTranslation } from "react-i18next"
import {
  RiArrowRightSLine,
  RiCpuLine,
  RiDatabase2Line,
  RiHardDrive2Line,
  RiPulseLine,
  RiRestartLine,
  RiShapesLine,
} from "@remixicon/react"
import { Area, AreaChart, CartesianGrid, XAxis, YAxis } from "recharts"
import { ChartContainer, ChartTooltip } from "@workspace/ui/components/chart"
import { Button } from "@workspace/ui/components/button"
import { Badge } from "@workspace/ui/components/badge"
import { ShellPanel } from "../layout/AppShell"
import { organizationPath } from "../../lib/organizations"
import { useDateFormat } from "../../lib/time-zone"
import { formatBytes } from "../../lib/container-files"
import { AppIcon } from "./AppIcon"
import type {
  ProjectOverview,
  ProjectResource,
  ProjectUsage,
} from "@ploydok/shared"

const healthStyle = {
  healthy: "success",
  incident: "destructive",
  stopped: "secondary",
  unknown: "outline",
  transition: "warning",
  empty: "secondary",
} as const

export function ProjectHealth({
  health,
}: {
  health: ProjectOverview["health"]
}) {
  const { t } = useTranslation("apps")
  return (
    <Badge variant={healthStyle[health]}>
      <span className="size-1.5 rounded-full bg-current" />
      {t(`projectView.health.${health}`)}
    </Badge>
  )
}

const metrics = [
  ["cpuPercent", RiCpuLine],
  ["memoryBytes", RiPulseLine],
  ["writableBytes", RiHardDrive2Line],
  ["restarts", RiRestartLine],
] as const
type Metric = (typeof metrics)[number][0]

export function resourcePath(resource: ProjectResource) {
  switch (resource.type) {
    case "app":
      return `apps/${resource.id}/settings`
    case "database":
      return `databases/${resource.id}`
    case "service":
      return `services/${resource.id}`
  }
}

export function ProjectResources({
  orgSlug,
  overview,
  monitoring,
}: {
  orgSlug: string
  overview: ProjectOverview
  monitoring: boolean
}) {
  const { t, i18n } = useTranslation("apps")
  const [metric, setMetric] = React.useState<Metric>("cpuPercent")
  const dates = useDateFormat()
  const [history, setHistory] = React.useState<
    Array<ProjectUsage & { time: number }>
  >([])
  const { resources, usage, sampledAt } = overview
  React.useEffect(() => {
    if (!usage) {
      setHistory([])
      return
    }
    setHistory((old) =>
      old.at(-1)?.time === sampledAt
        ? old
        : [...old.slice(-59), { ...usage, time: sampledAt }]
    )
  }, [sampledAt, usage])
  function format(key: Metric, value: number | null | undefined) {
    if (value == null) return t("common:unavailable")
    if (key === "cpuPercent")
      return (value / 100).toLocaleString(i18n.language, {
        style: "percent",
        maximumFractionDigits: 2,
      })
    if (key === "restarts") return String(value)
    return formatBytes(value)
  }
  const healthy = resources.filter((r) => r.health === "healthy").length
  const incidents = resources.filter((r) => r.health === "incident").length
  const measured = resources.filter((r) => r.usage).length
  const points = history.filter((p) => p[metric] !== null)
  return (
    <>
      <section className="grid min-w-0 gap-4 rounded-2xl bg-panel p-4 lg:grid-cols-[minmax(12rem,1fr)_3fr]">
        <div className="flex flex-col justify-center gap-2">
          <h2 className="text-sm font-medium">
            {t("projectView.healthTitle")}
          </h2>
          <ProjectHealth health={overview.health} />
          {!!resources.length && (
            <span className="text-xs text-muted-foreground">
              {t("projectView.counts", {
                healthy,
                total: resources.length,
                incidents,
              })}
            </span>
          )}
        </div>
        {overview.canManage && resources.length > 0 && (
          <div className="grid min-w-0 grid-cols-2 gap-2 md:grid-cols-4">
            {metrics.map(([key, Icon]) => {
              const content = (
                <>
                  <span className="flex items-center gap-2 text-xs text-muted-foreground">
                    <Icon className="size-4" />
                    {t(`projectView.${key}`)}
                  </span>
                  <span className="text-lg font-semibold tabular-nums">
                    {key === "writableBytes" &&
                    overview.diskPending &&
                    usage?.writableBytes == null ? (
                      <span
                        aria-busy="true"
                        className="block h-7 w-20 rounded skeleton-surface"
                      />
                    ) : (
                      format(key, usage?.[key])
                    )}
                  </span>
                </>
              )
              const className =
                "flex h-auto min-w-0 flex-col items-start gap-2 rounded-xl bg-panel-inset p-3 whitespace-normal"
              return monitoring ? (
                <Button
                  type="button"
                  className={className + " aria-pressed:border-primary"}
                  key={key}
                  variant="ghost"
                  aria-pressed={metric === key}
                  onClick={() => setMetric(key)}
                >
                  {content}
                </Button>
              ) : (
                <div key={key} className={className}>
                  {content}
                </div>
              )
            })}
          </div>
        )}
        {!overview.canManage && (
          <p className="self-center text-sm text-muted-foreground">
            {t("projectView.member")}
          </p>
        )}
        {overview.canManage && !!resources.length && (
          <p className="text-xs text-muted-foreground lg:col-span-2">
            {t("projectView.coverage", {
              measured,
              total: resources.length,
              containers: usage?.containers ?? 0,
            })}{" "}
            {t("projectView.diskHint")}
          </p>
        )}
      </section>
      {monitoring && overview.canManage && usage && (
        <ShellPanel
          title={t(`projectView.${metric}`)}
          description={t("projectView.sampling")}
        >
          {points.length < 4 ? (
            <p
              role="status"
              className="rounded-xl bg-panel-inset p-4 text-sm text-muted-foreground"
            >
              {usage[metric] == null
                ? t("common:unavailable")
                : t("projectView.samplingStart", { count: points.length })}
            </p>
          ) : (
            <ChartContainer
              className="aspect-auto h-52 w-full"
              config={{
                [metric]: {
                  label: t(`projectView.${metric}`),
                  color: "var(--chart-1)",
                },
              }}
            >
              <AreaChart
                data={history}
                margin={{ top: 8, right: 12, bottom: 0, left: 8 }}
              >
                <CartesianGrid vertical={false} />
                <XAxis
                  dataKey="time"
                  type="number"
                  domain={["dataMin", "dataMax"]}
                  tickFormatter={dates.time}
                  minTickGap={45}
                />
                <YAxis
                  width={80}
                  tickFormatter={(v) => format(metric, Number(v))}
                  allowDecimals={metric !== "restarts"}
                />
                <ChartTooltip
                  labelFormatter={(v) => dates.time(Number(v))}
                  formatter={(v) => [
                    format(metric, Number(v)),
                    t(`projectView.${metric}`),
                  ]}
                />
                <Area
                  dataKey={metric}
                  type="linear"
                  stroke={`var(--color-${metric})`}
                  strokeWidth={2}
                  fill={`var(--color-${metric})`}
                  fillOpacity={0.12}
                  isAnimationActive={false}
                />
              </AreaChart>
            </ChartContainer>
          )}
        </ShellPanel>
      )}
      <ShellPanel title={t("projectView.resources")}>
        {resources.length === 0 && (
          <p className="text-sm text-muted-foreground">
            {t("projectView.empty")}
          </p>
        )}
        <ul className="divide-y divide-border rounded-xl bg-panel-inset">
          {resources.map((row) => (
            <li key={row.type + row.id}>
              <Link
                to={organizationPath(orgSlug, resourcePath(row)) as never}
                className="grid grid-cols-[auto_minmax(0,1fr)_auto_auto] items-center gap-3 rounded-xl p-3 hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-ring"
              >
                {row.type === "app" ? (
                  <AppIcon name={row.name} className="size-8" />
                ) : row.type === "database" ? (
                  <RiDatabase2Line className="size-8 p-1" />
                ) : (
                  <RiShapesLine className="size-8 p-1" />
                )}
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium">{row.name}</p>
                  <p className="truncate text-xs text-muted-foreground">
                    {[t(`projects.${row.type}`), row.detail]
                      .filter(Boolean)
                      .join(" · ")}
                  </p>
                </div>
                <ProjectHealth health={row.health} />
                <RiArrowRightSLine className="size-4 text-muted-foreground" />
                {monitoring && overview.canManage && (
                  <dl className="col-span-full grid grid-cols-2 gap-3 text-xs sm:col-start-2 sm:grid-cols-4">
                    {metrics.map(([key]) => (
                      <div key={key}>
                        <dt className="text-muted-foreground">
                          {t(`projectView.${key}`)}
                        </dt>
                        <dd className="mt-1 font-medium tabular-nums">
                          {format(key, row.usage?.[key])}
                        </dd>
                      </div>
                    ))}
                  </dl>
                )}
              </Link>
            </li>
          ))}
        </ul>
      </ShellPanel>
    </>
  )
}
