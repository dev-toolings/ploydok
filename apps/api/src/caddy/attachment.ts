// SPDX-License-Identifier: AGPL-3.0-only
//
// Caddy ↔ project-network attachment.
//
// Workloads live on a per-project network (bridge for legacy docker apps,
// attachable overlay for Swarm). Caddy joins those networks so it can reach
// upstreams by container id or Swarm DNS while remaining the only ingress.
// Projects never share a data-plane network.

import { and, eq, inArray, isNotNull, ne, or } from "drizzle-orm"
import { apps as appsTable, projects as projectsTable, services as servicesTable, databases } from "@ploydok/db"
import type { Db } from "@ploydok/db"
import type { Agent } from "../agent"
import { isAlreadyExists, isNotFound, toAgentError } from "../agent/index.js"
import { childLogger } from "../logger"
import { projectNetworkName, projectSwarmNetworkName } from "../services/projects.js"

const log = childLogger("caddy-attach")

const CADDY_COMPOSE_NAMES = new Set(["ploydok-caddy", "ploydok-caddy-1"])

export type CaddyAttachmentState =
  | { state: "address_collision"; network: string; address: string; conflicting_endpoint: string }
  | { state: "attachment_pending"; network: string }

export class CaddyAttachmentError extends Error {
  constructor(readonly attachment: CaddyAttachmentState, cause: unknown) {
    super(`Caddy network ${attachment.network}: ${attachment.state}`, { cause })
    this.name = "CaddyAttachmentError"
  }
}

function attachmentError(err: unknown): unknown {
  const details = toAgentError(err).details
  try {
    const state = JSON.parse(details) as CaddyAttachmentState
    if (typeof state.network === "string" && (
      state.state === "attachment_pending" || (
        state.state === "address_collision" && typeof state.address === "string" &&
        typeof state.conflicting_endpoint === "string"
      )
    )) return new CaddyAttachmentError(state, err)
  } catch { /* Other agent failures keep their original type. */ }
  return err
}

export type CaddyContainerLite = {
  id: string
  name: string
  kind?: string
  status?: string
}

export type RunningAppNetworkRow = {
  runtime_mode: string | null
  status: string | null
  project_id: string
  network_name: string | null
  swarm_network_name: string | null
}

function normalizeContainerName(name: string): string {
  return name.replace(/^\//, "")
}

export function isCaddyIngressContainer(
  container: CaddyContainerLite
): boolean {
  const name = normalizeContainerName(container.name)
  if (/caddy[-_]admin/i.test(name)) return false
  if (CADDY_COMPOSE_NAMES.has(name)) return true
  if (/^ploydok[_-]caddy\.\d+\./.test(name)) return true
  return (
    container.kind === "infra" &&
    /(?:^|[-_])caddy(?:$|[.\-_])/i.test(name)
  )
}

function caddyStatusRank(status: string | undefined): number {
  const normalized = (status ?? "").toLowerCase()
  if (normalized.includes("unhealthy")) return 1
  if (normalized === "running" || normalized.includes("healthy")) return 3
  if (normalized.includes("starting")) return 2
  return 0
}

export function pickCaddyIngressContainer(
  containers: CaddyContainerLite[]
): CaddyContainerLite | null {
  const matches = containers.filter(isCaddyIngressContainer)
  if (matches.length === 0) return null
  return [...matches].sort(
    (left, right) => caddyStatusRank(right.status) - caddyStatusRank(left.status)
  )[0] ?? null
}

export function networksToAttachForRunningApps(
  rows: RunningAppNetworkRow[]
): string[] {
  const networks = new Set<string>()
  for (const row of rows) {
    if (!["running", "restarting"].includes(row.status ?? "")) continue
    if (row.runtime_mode === "swarm") {
      networks.add(
        row.swarm_network_name ?? projectSwarmNetworkName(row.project_id)
      )
      continue
    }
    if (row.network_name) networks.add(row.network_name)
  }
  return [...networks]
}

/**
 * Lazy cache for the Caddy container id. Docker does not re-allocate an id
 * while the container is alive, but a start-first rollout can leave the old
 * container around after it stops. Validate the cached id before reusing it
 * so a stopped task cannot keep accepting network attachments.
 */
let cachedCaddyId: string | null = null

/** Reset the cache, exposed for tests or post-restart reconciliation. */
export function resetCaddyIdCache(): void {
  cachedCaddyId = null
}

async function resolveCaddyContainerId(agent: Agent): Promise<string> {
  if (cachedCaddyId) {
    const cachedId = cachedCaddyId
    const runtime = await agent.inspectContainerHealth({ containerId: cachedId })
    const running = runtime.running === true || runtime.state === "running"
    if (!runtime.containerMissing && running) return cachedId
    resetCaddyIdCache()
  }
  const { containers } = await agent.listContainers({ kindFilter: "" })
  const match = pickCaddyIngressContainer(containers)
  if (match) {
    cachedCaddyId = match.id
    log.debug(
      { caddyId: match.id, name: match.name },
      "resolved caddy container"
    )
    return match.id
  }
  throw new Error(
    "caddy container not found (expected compose name ploydok-caddy[-1] or Swarm task ploydok_caddy.*). Is ingress running?"
  )
}

/**
 * Ensure Caddy is attached to `projectNetwork`. Idempotent: treats Docker's
 * 409 "already exists" as success for standalone containers. The agent migrates legacy Swarm Caddy tasks to the standalone runtime once.
 * Standalone overlays allocate through manager AttachNetwork without restarting
 * Caddy. Collision validation also runs on already-present endpoints.
 */
export async function ensureCaddyOnProjectNetwork(
  agent: Agent,
  projectNetwork: string,
): Promise<void> {
  const caddyId = await resolveCaddyContainerId(agent)
  try {
    await agent.networkConnect({
      networkId: projectNetwork,
      containerId: caddyId,
      aliases: [],
    })
    log.info({ projectNetwork, caddyId }, "caddy attached to project network")
  } catch (err) {
    const agentErr = toAgentError(err)
    if (isAlreadyExists(agentErr)) {
      log.debug({ projectNetwork, caddyId }, "caddy already on project network")
      return
    }
    // NOT_FOUND on the container id almost always means Caddy was recreated
    // (compose down/up). Invalidate the cache and retry once.
    if (isNotFound(agentErr) && /container/i.test(agentErr.details)) {
      resetCaddyIdCache()
      const freshId = await resolveCaddyContainerId(agent)
      try {
        await agent.networkConnect({
          networkId: projectNetwork,
          containerId: freshId,
          aliases: [],
        })
      } catch (freshError) {
        throw attachmentError(freshError)
      }
      log.info({ projectNetwork, caddyId: freshId }, "caddy re-attached after cache refresh")
      return
    }
    throw attachmentError(err)
  }
}

/**
 * Detach Caddy from `projectNetwork`. Called at project deletion right before
 * `network_remove` (Docker refuses to delete a network with active endpoints).
 * Idempotent: missing endpoint / missing network are non-fatal.
 */
export async function detachCaddyFromProjectNetwork(
  agent: Agent,
  projectNetwork: string,
): Promise<void> {
  let caddyId: string
  try {
    caddyId = await resolveCaddyContainerId(agent)
  } catch {
    // Caddy itself is gone: nothing to do.
    return
  }
  try {
    await agent.networkDisconnect({
      networkId: projectNetwork,
      containerId: caddyId,
      force: true,
    })
    log.info({ projectNetwork, caddyId }, "caddy detached from project network")
  } catch (err) {
    if (isNotFound(toAgentError(err))) {
      log.debug({ projectNetwork }, "caddy not on project network: nothing to detach")
      return
    }
    throw err
  }
}

/**
 * Boot-time reconciliation: attach Caddy to every live project network.
 * Swarm apps use the overlay; leftover docker apps keep the bridge.
 */
export async function reconcileCaddyAttachments(
  agent: Agent,
  db: Db
): Promise<{ attached: number; skipped: number; failed: number }> {
  const rows = await db
    .select({
      runtime_mode: appsTable.runtime_mode,
      status: appsTable.status,
      project_id: projectsTable.id,
      network_name: projectsTable.network_name,
      swarm_network_name: projectsTable.swarm_network_name,
    })
    .from(appsTable)
    .innerJoin(projectsTable, eq(appsTable.project_id, projectsTable.id))
    .where(inArray(appsTable.status, ["running", "restarting"]))


  const publicServices = await db.select({
    project_id: projectsTable.id,
    runtime_mode: servicesTable.runtime_mode,
    network_name: projectsTable.network_name,
    swarm_network_name: projectsTable.swarm_network_name,
  }).from(servicesTable)
    .innerJoin(projectsTable, eq(servicesTable.project_id, projectsTable.id))
    .where(
      and(
        eq(servicesTable.status, "running"),
        or(
          isNotNull(servicesTable.domain),
          eq(servicesTable.template_id, "cloudflared")
        )
      )
    )
  const networks = [
    ...new Set([
      ...networksToAttachForRunningApps(rows),
      ...publicServices.map((row) =>
        row.runtime_mode === "docker"
          ? (row.network_name ?? projectNetworkName(row.project_id))
          : (row.swarm_network_name ?? projectSwarmNetworkName(row.project_id))
      ),
    ]),
  ]
  const result = { attached: 0, skipped: 0, failed: 0 }
  if (networks.length === 0) {
    result.skipped++
    log.info(result, "caddy attachments reconciled")
    return result
  }
  for (const name of networks) {
    try {
      await ensureCaddyOnProjectNetwork(agent, name)
      result.attached++
    } catch (err) {
      log.warn({
        err, projectNetwork: name,
        attachment: err instanceof CaddyAttachmentError ? err.attachment : undefined,
      }, "reconcile: caddy attach failed")
      result.failed++
    }
  }
  log.info(result, "caddy attachments reconciled")
  return result
}

export async function projectHasRemainingNetworkConsumers(
  db: Pick<Db, "select">,
  projectId: string,
  deletingAppId?: string,
  activeOnly = false
): Promise<boolean> {
  const siblingApps = await db
    .select({ id: appsTable.id })
    .from(appsTable)
    .where(
      and(
        eq(appsTable.project_id, projectId),
        deletingAppId ? ne(appsTable.id, deletingAppId) : undefined,
        activeOnly
          ? inArray(appsTable.status, [
              "pending",
              "building",
              "running",
              "serving",
              "restarting",
              "deleting",
            ])
          : undefined
      )
    )
    .limit(1)

  if (siblingApps.length > 0) {
    return true
  }

  const projectDatabases = await db
    .select({ id: databases.id })
    .from(databases)
    .where(
      and(
        eq(databases.project_id, projectId),
        activeOnly
          ? inArray(databases.status, [
              "creating",
              "starting",
              "running",
              "degraded",
            ])
          : undefined
      )
    )
    .limit(1)

  if (projectDatabases.length > 0) {
    return true
  }

  const projectServices = await db
    .select({ id: servicesTable.id })
    .from(servicesTable)
    .where(
      and(
        eq(servicesTable.project_id, projectId),
        activeOnly
          ? inArray(servicesTable.status, ["pending", "running", "deleting"])
          : undefined
      )
    )
    .limit(1)

  return projectServices.length > 0
}

/** Remove only idle overlays. Docker remains the final guard against endpoint races. */
async function removeOverlay(agent: Agent, name: string): Promise<boolean> {
  // Fetch immediately before detaching: a deployment may have started since the
  // database consumer check. Old agents omit the inventory: fail closed.
  const inventory = await agent.ingressStatus()
  if (!inventory.overlayInventoryComplete)
    throw new Error("Agent overlay inventory unavailable")
  const overlay = inventory.projectOverlays.find((row) => row.name === name)
  if (overlay?.hasWorkloads) return false
  if (!overlay) return true
  await detachCaddyFromProjectNetwork(agent, name)
  try {
    await agent.networkRemove({ networkId: name })
  } catch (err) {
    if (!isNotFound(toAgentError(err))) throw err
  }
  log.info({ projectNetwork: name }, "unused project overlay removed")
  return true
}

async function clearOverlayNames(
  db: Pick<Db, "update">,
  projectId: string
): Promise<void> {
  await db
    .update(projectsTable)
    .set({ swarm_network_name: null })
    .where(eq(projectsTable.id, projectId))
}

/** Last-consumer and organization deletion share the same teardown contract. */
export async function removeProjectNetworks(
  agent: Agent,
  db: Pick<Db, "select" | "update">,
  projectId: string
): Promise<void> {
  const [project] = await db
    .select({
      network_name: projectsTable.network_name,
      swarm_network_name: projectsTable.swarm_network_name,
    })
    .from(projectsTable)
    .where(eq(projectsTable.id, projectId))
    .limit(1)
  if (!project) return
  const overlay =
    project.swarm_network_name ?? projectSwarmNetworkName(projectId)
  if (!(await removeOverlay(agent, overlay)))
    throw new Error(`Project overlay still has workloads: ${overlay}`)
  await clearOverlayNames(db, projectId)
  if (project.network_name) {
    await detachCaddyFromProjectNetwork(agent, project.network_name)
    try {
      await agent.networkRemove({ networkId: project.network_name })
    } catch (err) {
      if (!isNotFound(toAgentError(err))) throw err
    }
    await db
      .update(projectsTable)
      .set({ network_name: null })
      .where(eq(projectsTable.id, projectId))
  }
}

/** Periodic repair includes overlays left behind by already-deleted projects. */
export async function reconcileUnusedProjectOverlays(
  agent: Agent,
  db: Db
): Promise<{ removed: number; failed: number }> {
  const result = { removed: 0, failed: 0 }
  const inventory = await agent.ingressStatus()
  // Compatibility with older agents must never turn missing inventory into permission to delete.
  if (!inventory.overlayInventoryComplete)
    throw new Error("Agent overlay inventory unavailable")
  const projects = await db
    .select({
      id: projectsTable.id,
      swarm_network_name: projectsTable.swarm_network_name,
    })
    .from(projectsTable)
  for (const overlay of inventory.projectOverlays) {
    if (!overlay.name.startsWith("ploydok-swarm-proj-") || overlay.hasWorkloads)
      continue
    try {
      const project = projects.find(
        (row) =>
          row.swarm_network_name === overlay.name ||
          projectSwarmNetworkName(row.id) === overlay.name
      )
      // Retain networks during deploy/start transitions. Actual workload
      // endpoints protect stopped or failed resources still attached to Docker.
      if (
        project &&
        (await projectHasRemainingNetworkConsumers(
          db,
          project.id,
          undefined,
          true
        ))
      )
        continue
      if (!(await removeOverlay(agent, overlay.name))) continue
      if (project) await clearOverlayNames(db, project.id)
      result.removed++
    } catch (err) {
      result.failed++
      log.warn(
        { err, projectNetwork: overlay.name },
        "unused project overlay cleanup failed"
      )
    }
  }
  return result
}
