// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { Link } from "@tanstack/react-router"
import { useQuery } from "@tanstack/react-query"
import { useTranslation } from "react-i18next"
import {
  RiArrowRightLine,
  RiArrowRightUpLine,
  RiDatabase2Line,
  RiDraggable,
  RiFocus3Line,
  RiRefreshLine,
  RiShapesLine,
  RiZoomInLine,
  RiZoomOutLine,
} from "@remixicon/react"
import { Button } from "@workspace/ui/components/button"
import { Skeleton } from "@workspace/ui/components/skeleton"
import { usePendingAction } from "../../lib/hooks/use-pending-action"
import { apiFetch } from "../../lib/api"
import { organizationPath } from "../../lib/organizations"
import { projectPath } from "../../lib/application-projects"
import { ShellPanel } from "../layout/AppShell"
import { AppIcon } from "./AppIcon"
import { ProjectHealth, resourcePath } from "./ProjectMonitoring"
import type {
  ProjectDependency,
  ProjectOverview,
  ProjectResource,
} from "@ploydok/shared"

const width = 242
const height = 112
const gap = 116
type Point = { x: number; y: number }
const nodeId = (row: ProjectResource) => row.type + ":" + row.id

// Place clients before their dependencies. Disconnected nodes and cycles
// still get their own slots, including projects with no known connections.
function placeNodes(nodes: Array<string>, edges: Array<ProjectDependency>) {
  const remaining = new Set(nodes)
  const columns: Array<Array<string>> = []
  while (remaining.size) {
    const targets = new Set(
      edges.filter((e) => remaining.has(e.source)).map((e) => e.target)
    )
    const ready = [...remaining].filter((id) => !targets.has(id))
    if (!ready.length) ready.push([...remaining][0])
    columns.push(ready)
    for (const id of ready) remaining.delete(id)
  }
  const slots = Math.max(1, ...columns.map((column) => column.length))
  const positions = new Map<string, Point>()
  columns.forEach((column, i) =>
    column.forEach((id, j) => {
      positions.set(id, {
        x: 52 + i * (width + gap),
        y: 126 + (j + (slots - column.length) / 2) * (height + 56),
      })
    })
  )
  return positions
}

function connection(a: Point, b: Point) {
  const from = a.x + width
  const to = b.x
  const y = a.y + height / 2
  const end = b.y + height / 2
  const bend = (from + to) / 2
  if (to - from > 12 && to - from < width + gap)
    return `M${from} ${y} C${bend} ${y} ${bend} ${end} ${to - 7} ${end}`
  if (Math.abs(a.x - b.x) < width && b.y > a.y + height) {
    return `M${from} ${y} C${from + 56} ${y} ${b.x + width + 56} ${end} ${b.x + width + 6} ${end}`
  }
  const x1 = a.x + width / 2
  const x2 = b.x + width / 2
  const top = Math.max(10, Math.min(a.y, b.y) - 88)
  return `M${x1} ${a.y} V${top + 24} Q${x1} ${top} ${x1 + (x2 > x1 ? 24 : -24)} ${top} H${x2 + (x2 > x1 ? -24 : 24)} Q${x2} ${top} ${x2} ${top + 24} V${b.y - 7}`
}

export default function ProjectArchitecture({
  organizationId,
  orgSlug,
  overview,
}: {
  organizationId: string
  orgSlug: string
  overview: ProjectOverview
}) {
  const { t } = useTranslation("apps")
  const { project, environmentId, resources } = overview
  const result = useQuery({
    queryKey: [
      "application-projects",
      organizationId,
      project.id,
      "dependencies",
      environmentId,
    ],
    queryFn: () =>
      apiFetch<{ edges: Array<ProjectDependency> }>(
        projectPath(organizationId, project.id, "dependencies", environmentId)
      ),
    staleTime: 0,
    refetchInterval: 30_000,
  })
  const refresh = usePendingAction(() => result.refetch())
  const nodes = new Map(resources.map((row) => [nodeId(row), row]))
  const edges = (result.data?.edges ?? []).filter(
    (e) => nodes.has(e.source) && nodes.has(e.target)
  )
  const viewport = React.useRef<HTMLDivElement>(null)
  const [available, setAvailable] = React.useState(0)
  const [zoom, setZoom] = React.useState(1)
  const [moved, setMoved] = React.useState(new Map<string, Point>())
  const drag = React.useRef<{ id: string; start: Point; origin: Point } | null>(
    null
  )
  const [highlight, setHighlight] = React.useState<string | null>(null)
  const marker = React.useId().replaceAll(":", "")
  const ready = !!result.data && !result.error && resources.length > 0
  React.useEffect(() => {
    const element = viewport.current
    if (!element) return
    const resize = new ResizeObserver(([entry]) => {
      setAvailable(entry.contentRect.width)
    })
    resize.observe(element)
    return () => resize.disconnect()
  }, [ready])
  const positions = placeNodes([...nodes.keys()], edges)
  for (const [id, p] of moved) if (nodes.has(id)) positions.set(id, p)
  const points = [...positions.values()]
  const canvasWidth = Math.max(
    ...points.map((p) => p.x + width + 60),
    width + 112
  )
  const canvasHeight = Math.max(346, ...points.map((p) => p.y + height + 80))
  const scale =
    zoom * Math.min(1, Math.max(0.75, (available || canvasWidth) / canvasWidth))
  function reposition(id: string, x: number, y: number) {
    setMoved((previous) =>
      new Map(previous).set(id, { x: Math.max(24, x), y: Math.max(48, y) })
    )
  }
  const connected = (e: ProjectDependency) =>
    !highlight || e.source === highlight || e.target === highlight
  return (
    <ShellPanel
      title={t("architecture.title")}
      description={t("architecture.hint")}
      action={
        <div className="flex items-center gap-1">
          <Button
            size="icon-sm"
            variant="outline"
            aria-label={t("architecture.out")}
            disabled={zoom <= 0.6}
            onClick={() => setZoom(Math.max(0.6, zoom - 0.2))}
          >
            <RiZoomOutLine />
          </Button>
          <span className="w-14 text-center text-xs tabular-nums">
            {Math.round(scale * 100)}%
          </span>
          <Button
            size="icon-sm"
            variant="outline"
            aria-label={t("architecture.in")}
            disabled={zoom >= 1.8}
            onClick={() => setZoom(Math.min(1.8, zoom + 0.2))}
          >
            <RiZoomInLine />
          </Button>
          <Button
            size="icon-sm"
            variant="outline"
            aria-label={t("architecture.reset")}
            onClick={() => {
              setZoom(1)
              setMoved(new Map())
              viewport.current?.scrollTo(0, 0)
            }}
          >
            <RiFocus3Line />
          </Button>
          <Button
            size="icon-sm"
            variant="outline"
            aria-label={t("common:refresh")}
            loading={refresh.pending}
            onClick={() => void refresh.run()}
          >
            <RiRefreshLine />
          </Button>
        </div>
      }
    >
      {result.isLoading ? (
        <Skeleton className="h-80 w-full" aria-label={t("common:loading")} />
      ) : result.error ? (
        <p role="alert" className="text-sm text-destructive">
          {result.error.message}
        </p>
      ) : !resources.length ? (
        <p className="text-sm text-muted-foreground">
          {t("projectView.empty")}
        </p>
      ) : (
        <>
          <div
            ref={viewport}
            className="max-h-[65vh] overflow-auto rounded-xl border border-border bg-panel-inset"
            style={{
              // Scrollbars must not change the width used to fit the graph.
              scrollbarGutter: "stable",
              backgroundImage:
                "radial-gradient(circle, color-mix(in srgb, var(--muted-foreground) 25%, transparent) 1px, transparent 1px)",
              backgroundSize: "18px 18px",
            }}
          >
            <div
              className="relative mx-auto overflow-clip"
              style={{
                width: canvasWidth * scale,
                height: canvasHeight * scale,
              }}
            >
              <div
                className="absolute top-0 left-0 origin-top-left"
                style={{
                  width: canvasWidth,
                  height: canvasHeight,
                  transform: `scale(${scale})`,
                }}
              >
                <svg
                  aria-hidden="true"
                  width={canvasWidth}
                  height={canvasHeight}
                  className="pointer-events-none absolute inset-0"
                >
                  <defs>
                    <marker
                      id={marker}
                      markerWidth="7"
                      markerHeight="7"
                      refX="4"
                      refY="3"
                      orient="auto"
                      viewBox="0 0 6 6"
                    >
                      <path d="M0 0 6 3 0 6Z" fill="var(--primary)" />
                    </marker>
                  </defs>
                  {edges.map((edge) => (
                    <path
                      key={edge.source + edge.target}
                      d={connection(
                        positions.get(edge.source)!,
                        positions.get(edge.target)!
                      )}
                      markerEnd={`url(#${marker})`}
                      stroke="var(--primary)"
                      strokeWidth={2}
                      strokeDasharray={
                        edge.kind === "database" ? "6 4" : undefined
                      }
                      fill="none"
                      opacity={connected(edge) ? 0.9 : 0.16}
                    />
                  ))}
                </svg>
                {resources.map((row) => {
                  const id = nodeId(row)
                  const pos = positions.get(id)!
                  return (
                    <article
                      key={id}
                      className="absolute flex flex-col justify-between rounded-xl border border-border bg-panel-inset p-3 shadow-sm focus-within:border-primary hover:border-primary"
                      onMouseEnter={() => setHighlight(id)}
                      onMouseLeave={() => setHighlight(null)}
                      onFocus={() => setHighlight(id)}
                      onBlur={() => setHighlight(null)}
                      style={{ width, height, left: pos.x, top: pos.y }}
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        {row.type === "app" ? (
                          <AppIcon name={row.name} className="size-8" />
                        ) : row.type === "database" ? (
                          <RiDatabase2Line className="size-6" />
                        ) : (
                          <RiShapesLine className="size-6" />
                        )}
                        <Link
                          to={
                            organizationPath(
                              orgSlug,
                              resourcePath(row)
                            ) as never
                          }
                          title={row.name}
                          className="min-w-0 flex-1 truncate rounded-sm text-sm font-semibold hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          {row.name}
                        </Link>
                        <Button
                          size="icon-sm"
                          variant="ghost"
                          className="cursor-grab touch-none active:cursor-grabbing"
                          aria-label={t("architecture.move", {
                            name: row.name,
                          })}
                          onPointerDown={(e) => {
                            e.currentTarget.setPointerCapture(e.pointerId)
                            drag.current = {
                              id,
                              start: { x: e.clientX, y: e.clientY },
                              origin: pos,
                            }
                          }}
                          onPointerMove={(e) => {
                            const state = drag.current
                            if (state?.id === id)
                              reposition(
                                id,
                                state.origin.x +
                                  (e.clientX - state.start.x) / scale,
                                state.origin.y +
                                  (e.clientY - state.start.y) / scale
                              )
                          }}
                          onLostPointerCapture={() => {
                            drag.current = null
                          }}
                          onKeyDown={(event) => {
                            if (
                              ![
                                "ArrowUp",
                                "ArrowDown",
                                "ArrowLeft",
                                "ArrowRight",
                              ].includes(event.key)
                            )
                              return
                            event.preventDefault()
                            reposition(
                              id,
                              pos.x +
                                (event.key === "ArrowLeft"
                                  ? -16
                                  : event.key === "ArrowRight"
                                    ? 16
                                    : 0),
                              pos.y +
                                (event.key === "ArrowUp"
                                  ? -16
                                  : event.key === "ArrowDown"
                                    ? 16
                                    : 0)
                            )
                          }}
                        >
                          <RiDraggable />
                        </Button>
                      </div>
                      <span className="truncate text-xs text-muted-foreground">
                        {row.detail ?? t(`projects.${row.type}`)}
                      </span>
                      <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                        <span>{t(`projects.${row.type}`)}</span>
                        <ProjectHealth health={row.health} />
                      </div>
                    </article>
                  )
                })}
              </div>
            </div>
          </div>
          <h3 className="mt-4 mb-2 text-sm font-medium">
            {t("architecture.links", { count: edges.length })}
          </h3>
          {!edges.length && (
            <p className="text-sm text-muted-foreground">
              {t("architecture.empty")}
            </p>
          )}
          <ul className="grid gap-2 lg:grid-cols-2">
            {edges.map((edge) => {
              const from = nodes.get(edge.source)!
              const target = nodes.get(edge.target)!
              return (
                <li key={edge.source + edge.target} className="min-w-0">
                  <Link
                    to={
                      organizationPath(orgSlug, resourcePath(target)) as never
                    }
                    className="flex min-w-0 items-center gap-2 rounded-lg bg-panel-inset px-3 py-2 text-sm hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <span className="truncate">{from.name}</span>
                    <RiArrowRightLine className="size-4 shrink-0 text-primary" />
                    <span className="truncate">{target.name}</span>
                    <span className="ml-auto shrink-0 text-xs text-muted-foreground">
                      {t(`architecture.${edge.kind}`)}
                    </span>
                    <RiArrowRightUpLine className="size-4 shrink-0" />
                  </Link>
                </li>
              )
            })}
          </ul>
        </>
      )}
    </ShellPanel>
  )
}
