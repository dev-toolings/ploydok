// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq, isNull } from "drizzle-orm"
import { apps, databases, services, type Db } from "@ploydok/db"
import type { ContainerSnapshot } from "@ploydok/agent-proto"
import type {
  ProjectOverview,
  ProjectResource,
  ProjectUsage,
  ResourceHealth,
} from "@ploydok/shared"

interface Resource extends Pick<
  ProjectResource,
  "id" | "type" | "name" | "detail"
> {
  status: string | null
  health?: string
  replicas?: number
  external?: boolean
  hosts?: Array<string | null>
}

export async function listProjectResources(
  db: Db,
  orgId: string,
  projectId: string,
  owner: boolean,
  environmentId: string | null = null
): Promise<Resource[]> {
  const within = (table: typeof apps | typeof databases | typeof services) =>
    and(
      eq(table.project_id, orgId),
      eq(table.application_project_id, projectId),
      environmentId === null
        ? isNull(table.application_environment_id)
        : eq(table.application_environment_id, environmentId)
    )
  const [applications, stores, templates] = await Promise.all([
    db
      .select({
        id: apps.id,
        name: apps.name,
        detail: apps.domain,
        internal: apps.swarm_service_name,
        container: apps.container_id,
        status: apps.status,
        replicas: apps.replicas,
        routing: apps.routing_status,
      })
      .from(apps)
      .where(within(apps)),
    db
      .select({
        id: databases.id,
        name: databases.name,
        detail: databases.kind,
        host: databases.host,
        publicHost: databases.public_host,
        status: databases.status,
        health: databases.health_status,
        mode: databases.management_mode,
      })
      .from(databases)
      .where(within(databases)),
    owner
      ? db
          .select({
            id: services.id,
            name: services.name,
            detail: services.template_id,
            domain: services.domain,
            names: services.swarm_service_names,
            status: services.status,
          })
          .from(services)
          .where(within(services))
      : [],
  ])
  return [
    ...applications.map((row) => ({
      ...row,
      type: "app" as const,
      health: row.routing,
      hosts: [row.detail, row.internal, row.container],
    })),
    ...stores.map((row) => ({
      ...row,
      type: "database" as const,
      external: row.mode === "external",
      hosts: [row.host, row.publicHost],
    })),
    ...templates.map((row) => ({
      ...row,
      type: "service" as const,
      hosts: [row.domain, ...(row.names ?? [])],
    })),
  ].sort((a, b) => a.name.localeCompare(b.name))
}

type Sample = Pick<
  ContainerSnapshot,
  | "id"
  | "kind"
  | "appId"
  | "serviceId"
  | "status"
  | "cpuPct"
  | "memBytes"
  | "restartCount"
>

function healthOf(
  row: Resource,
  active: Sample[],
  monitored: boolean
): ResourceHealth {
  if (
    row.status === "failed" ||
    row.status === "degraded" ||
    active.some((s) => s.status === "unhealthy")
  )
    return "incident"
  if (row.status === "stopped") return "stopped"
  if (["action_required", "degraded", "unhealthy"].includes(row.health ?? ""))
    return "incident"
  if (!row.status) return "unknown"
  if (row.status !== "running" && row.status !== "serving") return "transition"
  if (active.some((s) => s.status === "starting")) return "transition"
  if (row.external) return row.health === "healthy" ? "healthy" : "unknown"
  if (row.status === "serving") return "healthy"
  if (!monitored || !active.length) return "unknown"
  return active.length < (row.replicas ?? 1) ? "incident" : "healthy"
}

function total(parts: ProjectUsage[]): ProjectUsage | null {
  if (!parts.length) return null
  return parts.reduce((a, b) => ({
    containers: a.containers + b.containers,
    cpuPercent: a.cpuPercent + b.cpuPercent,
    memoryBytes: a.memoryBytes + b.memoryBytes,
    writableBytes:
      a.writableBytes === null || b.writableBytes === null
        ? null
        : a.writableBytes + b.writableBytes,
    restarts: a.restarts + b.restarts,
  }))
}

export function projectSnapshot(
  rows: Resource[],
  snapshots: Sample[] | null,
  sizes?: Record<string, number>
): Pick<ProjectOverview, "resources" | "usage" | "health"> {
  const grouped = new Map<string, Sample[]>()
  for (const sample of snapshots ?? []) {
    // Swarm retains old stopped tasks during rolling deployments.
    if (!["running", "starting", "unhealthy"].includes(sample.status)) continue
    const id =
      sample.kind === "service"
        ? sample.serviceId || sample.appId
        : sample.appId
    if (!id) continue
    const key = (sample.kind || "app") + ":" + id
    const group = grouped.get(key) ?? []
    group.push(sample)
    grouped.set(key, group)
  }

  const resources = rows.map((row) => {
    const { type, id, name, detail } = row
    const active = grouped.get(type + ":" + id) ?? []
    const usage = total(
      active.map((s) => ({
        containers: 1,
        cpuPercent: s.cpuPct,
        memoryBytes: s.memBytes,
        writableBytes: sizes?.[s.id] ?? null,
        restarts: s.restartCount,
      }))
    )
    return {
      type,
      id,
      name,
      detail,
      health: healthOf(row, active, snapshots !== null),
      usage,
    }
  })
  const priority: ResourceHealth[] = [
    "incident",
    "unknown",
    "transition",
    "stopped",
    "healthy",
  ]
  return {
    resources,
    health:
      priority.find((state) => resources.some((r) => r.health === state)) ??
      "empty",
    usage: total(resources.flatMap((r) => (r.usage ? [r.usage] : []))),
  }
}
