// SPDX-License-Identifier: AGPL-3.0-only
//
// Swarm runtime runner for app-level load balancing.

import * as grpc from "@grpc/grpc-js"
import { and, desc, eq, inArray } from "drizzle-orm"
import { AgentClient } from "@ploydok/agent-proto"
import type {
  ListContainersResponse,
  ListServiceTasksResponse,
  LogLine,
  ServiceCreateResponse,
  ServiceRollbackResponse,
  ServiceUpdateImageResponse,
  SwarmEnsureSingleNodeResponse,
  SwarmServiceSpec,
  SwarmTaskSnapshot,
} from "@ploydok/agent-proto"
import { apps, builds, projects } from "@ploydok/db"
import type { Db } from "@ploydok/db"
import { createAgentClient } from "../agent/client.js"
import { toAgentError } from "../agent/errors.js"
import { singleNodeSwarmRequest } from "../agent/swarm-init.js"
import { CaddyClient } from "../caddy/client.js"
import { publishHealthyAppRoute, syncAppDomainAliases } from "../domains/routing.js"
import { assertDomainAvailable, withDomainLock } from "../domains/availability.js"
import { ensureCaddyOnProjectNetwork } from "../caddy/attachment.js"
import { getSharedAgent } from "../debug/singletons.js"
import { listRuntimeAppVolumeMounts } from "../services/app-volumes.js"
import {
  ensureProjectDatabasesOnSwarmNetwork,
  ensureProjectSwarmNetwork,
} from "../services/projects.js"
import { purgeCloudflareForApp } from "../cloudflare/purge.js"
import { logBus } from "./log-bus.js"
import { workerLog } from "./logger.js"
import { buildEnvForDeploy } from "../secrets/resolver.js"
import { classifyAppDomainWithInstanceBase } from "../domains/app-domain.js"
import { PLANS } from "@ploydok/shared"
import type { PlanName } from "@ploydok/shared"
import { healthcheckTest } from "./healthcheck-shell.js"
import {
  currentDeployLease,
  currentDeployLeaseCondition,
  DeployLeaseLostError,
  fenceDeploySideEffect,
  runOwnedDeployReconciliation,
} from "./app-deploy-lock.js"

const DEFAULT_TASK_POLL_MS = 2_000
const DEFAULT_TASK_TIMEOUT_MS = 180_000
const FAILURE_LOG_LINES = 30
const FAILURE_LOG_TIMEOUT_MS = 5_000

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function grpcUnary<Res>(
  fn: (...args: any[]) => grpc.ClientUnaryCall,
  req: unknown
): Promise<Res> {
  return new Promise<Res>((resolve, reject) => {
    fn(req, (err: grpc.ServiceError | null, res: Res) => {
      if (err) reject(err)
      else resolve(res)
    })
  })
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function runtimeServiceName(app: { id: string; slug: string }): string {
  const slug = app.slug
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 36)
  const token = app.id
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "")
    .slice(0, 10)
  return `ploydok-app-${slug || "app"}-${token}`
}

function resolveResourceLimits(row: {
  plan: string
  cpu_limit: number | null
  mem_limit_bytes: number | null
  pids_limit: number | null
}) {
  const plan = PLANS[row.plan as PlanName] ?? null
  return {
    cpu: row.cpu_limit ?? plan?.cpu ?? 0,
    memoryBytes: row.mem_limit_bytes ?? (plan ? plan.memMB * 1024 * 1024 : 0),
    pidsLimit: row.pids_limit ?? plan?.pids ?? 0,
  }
}

function taskIsRunning(status: string): boolean {
  const normalized = status.toLowerCase()
  return normalized.includes("up ") || normalized.includes("running")
}

function isUnavailableRollbackImage(error: unknown): boolean {
  const agentError = toAgentError(error)
  const detail = `${agentError.details} ${agentError.message}`.toLowerCase()
  return /manifest unknown|manifest .*not found|no such image|image .*not found|not found.*image|pull access denied|repository .*does not exist|failed to resolve source metadata/.test(
    detail
  )
}

class UnavailableRollbackImageError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "UnavailableRollbackImageError"
  }
}

export function taskIsHealthy(
  task: SwarmTaskSnapshot,
  hasHealthcheck = true
): boolean {
  if (task.running === false) return false
  if (task.serviceBinding !== undefined && task.serviceBinding !== "ready") return false
  const reportedCheck = task.healthStatus !== undefined && task.healthStatus !== "none"
  const legacyCheck = /\((?:healthy|unhealthy|health:\s*starting)\)/i.test(task.status)
  if (!hasHealthcheck && !reportedCheck && !legacyCheck) {
    if (task.running !== undefined) return task.running
    return taskIsRunning(task.status)
  }
  if (task.healthStatus !== undefined) {
    return task.running === true && task.healthStatus === "healthy"
  }
  // Older agents expose health only in the Docker status text.
  return taskIsRunning(task.status) && /\(healthy\)/i.test(task.status)
}

/** One readable line per task instead of the raw snapshot. */
export function describeTasks(tasks: readonly SwarmTaskSnapshot[]): string {
  if (tasks.length === 0) return "no task scheduled"
  return tasks
    .map((task) =>
      [
        `task ${task.id.slice(0, 12)}`,
        `state=${task.state || task.status || "unknown"}`,
        task.running === false && task.exitCode !== undefined && task.exitCode >= 0
          ? `exit=${task.exitCode}`
          : null,
        task.healthStatus && task.healthStatus !== "none"
          ? `health=${task.healthStatus}`
          : null,
        task.serviceBinding ? `binding=${task.serviceBinding}` : null,
        task.error ? `error=${task.error}` : null,
      ]
        .filter(Boolean)
        .join(" ")
    )
    .join("; ")
}

/** The task whose container output best explains a failed rollout. */
export function taskForLogs(
  tasks: readonly SwarmTaskSnapshot[]
): SwarmTaskSnapshot | undefined {
  const withContainer = tasks.filter((task) => task.containerId)
  return (
    withContainer.find((task) => task.running === false) ??
    withContainer.find((task) => task.healthStatus === "unhealthy") ??
    withContainer[0]
  )
}

function readContainerTail(
  agent: InstanceType<typeof AgentClient>,
  containerId: string
): Promise<string[]> {
  return new Promise((resolve) => {
    const lines: string[] = []
    const stream = agent.containerLogs({
      containerId,
      follow: false,
      sinceUnix: 0,
      tail: FAILURE_LOG_LINES,
    })
    const done = () => {
      clearTimeout(timer)
      resolve(lines)
    }
    // Logs only enrich the failure: never let them hang or mask it.
    const timer = setTimeout(() => {
      stream.cancel()
      resolve(lines)
    }, FAILURE_LOG_TIMEOUT_MS)
    stream.on("data", (entry: LogLine) => lines.push(entry.line))
    stream.on("end", done)
    stream.on("error", done)
  })
}

class SwarmRolloutError extends Error {
  constructor(message: string, readonly automaticRollback: boolean) {
    super(message)
    this.name = "SwarmRolloutError"
  }
}

export async function waitForServiceHealthy(opts: {
  agent: InstanceType<typeof AgentClient>
  serviceName: string
  replicas: number
  channel: string
  hasHealthcheck?: boolean
  failOnUnavailableImage?: boolean
  timeoutMs?: number
  pollMs?: number
  expectUpdate?: boolean
  nativeRollback?: boolean
  repairBinding?: boolean
}) {
  const timeoutAt = Date.now() + (opts.timeoutMs ?? DEFAULT_TASK_TIMEOUT_MS)
  let last: ListServiceTasksResponse | null = null
  let failure: string | undefined
  let automaticRollback = false
  let unbound = new Set<string>()
  const replacedSlots = new Set<number>()
  while (Date.now() < timeoutAt) {
    await fenceDeploySideEffect()
    last = await grpcUnary<ListServiceTasksResponse>(
      opts.agent.listServiceTasks.bind(opts.agent),
      { serviceName: opts.serviceName, includeHistory: true }
    )
    if (last.updateState === undefined) {
      throw new Error("Swarm rollout inspection is unavailable: upgrade the agent before deploying")
    }
    const state = last.updateState
    automaticRollback = state.startsWith("rollback_") && !opts.nativeRollback
    if (state === "paused" || state === "rollback_paused" || automaticRollback) {
      failure = `update ${state}${last.updateMessage ? `: ${last.updateMessage}` : ""}`
      break
    }
    if (opts.failOnUnavailableImage) {
      const unavailableTask = last.tasks.find(
        (task) => task.matchesServiceSpec === true && task.error && isUnavailableRollbackImage(task.error)
      )
      if (unavailableTask) {
        throw new UnavailableRollbackImageError(unavailableTask.error)
      }
    }
    const healthy = new Set(last.tasks.filter((task) =>
      task.matchesServiceSpec === true &&
      task.desiredState === "running" &&
      taskIsHealthy(task, opts.hasHealthcheck ?? true)
    ).map((task) => task.slot))
    const completed = opts.nativeRollback
      ? state === "rollback_completed"
      : state === "completed" || (!opts.expectUpdate && state === "")
    if (completed && healthy.size >= opts.replicas) return last
    // Swarm treats a stopped task during its update monitor as a rollout
    // failure and may roll back the entire service. Require two consecutive
    // missing reports for the same task after that monitor has finished.
    if (!completed) {
      unbound.clear()
    } else if (opts.repairBinding && !opts.nativeRollback) {
      const missing = last.tasks.filter((task) =>
        task.serviceBinding === "missing" && task.running && task.healthStatus === "healthy" &&
        task.matchesServiceSpec && task.desiredState === "running" &&
        task.serviceName === opts.serviceName && task.containerId && !healthy.has(task.slot)
      )
      for (const task of missing) {
        if (!unbound.has(task.containerId) || replacedSlots.has(task.slot)) continue
        await fenceDeploySideEffect()
        replacedSlots.add(task.slot)
        logBus.publish(opts.channel, `[swarm] replacing task ${task.id.slice(0, 12)} missing from service discovery`)
        // The app service uses restart_condition=any. Swarm schedules a new
        // task without changing the service definition or its rollback target.
        await grpcUnary(opts.agent.containerStop.bind(opts.agent), {
          containerId: task.containerId,
          timeoutSeconds: 0,
        })
      }
      unbound = new Set(missing.map((task) => task.containerId))
    }
    logBus.publish(
      opts.channel,
      `[swarm] waiting for healthy tasks ${healthy.size}/${opts.replicas} (update=${state || "none"})`
    )
    await sleep(opts.pollMs ?? DEFAULT_TASK_POLL_MS)
  }
  const tasks = last?.tasks ?? []
  const desiredTasks = tasks.filter((task) => task.matchesServiceSpec === true)
  const failedTasks = tasks.filter((task) => task.error || task.healthStatus === "unhealthy")
  const culprit = taskForLogs(failedTasks) ?? taskForLogs(desiredTasks) ?? taskForLogs(tasks)
  const output = culprit
    ? await readContainerTail(opts.agent, culprit.containerId)
    : []
  for (const line of output) {
    logBus.publish(opts.channel, `[container] ${line}`)
  }
  const summary = `Swarm service ${opts.serviceName} ${failure ?? `did not reach ${opts.replicas} healthy task(s)`}: ${describeTasks(tasks)}`
  throw Object.assign(
    new SwarmRolloutError(
      output.length > 0
        ? `${summary}\nLast container output:\n${output.join("\n")}`
        : summary,
      automaticRollback
    ),
    { classifyMessage: summary }
  )
}

export interface RunSwarmDeployOptions {
  appId: string
  imageRef: string
  env: Record<string, string>
  runtimePort?: number
  db: Db
  agentSocketPath?: string
  caddyBaseUrl?: string
  registryAuth?: { username: string; password: string }
  onHealthWait?: (waiting: boolean) => Promise<void>
  onLive?: (info: RunSwarmDeployResult) => void | Promise<void>
}

export interface RunSwarmDeployResult {
  serviceName: string
  runtimeRef: string
  routeApplied: boolean
}

export async function runSwarmDeploy(
  opts: RunSwarmDeployOptions
): Promise<RunSwarmDeployResult> {
  const { appId, imageRef, db } = opts
  const channel = `runtime:${appId}`
  const rows = await db
    .select({
      id: apps.id,
      slug: apps.slug,
      domain: apps.domain,
      runtime_port: apps.runtime_port,
      healthcheck_path: apps.healthcheck_path,
      healthcheck_port: apps.healthcheck_port,
      healthcheck_interval_s: apps.healthcheck_interval_s,
      healthcheck_timeout_s: apps.healthcheck_timeout_s,
      healthcheck_retries: apps.healthcheck_retries,
      healthcheck_start_period_s: apps.healthcheck_start_period_s,
      runtime_has_healthcheck: apps.runtime_has_healthcheck,
      plan: apps.plan,
      cpu_limit: apps.cpu_limit,
      mem_limit_bytes: apps.mem_limit_bytes,
      pids_limit: apps.pids_limit,
      project_id: apps.project_id,
      owner_id: projects.owner_id,
      replicas: apps.replicas,
      update_order: apps.update_order,
      update_parallelism: apps.update_parallelism,
      update_delay_s: apps.update_delay_s,
      update_monitor_s: apps.update_monitor_s,
      failure_action: apps.failure_action,
      stop_grace_period_s: apps.stop_grace_period_s,
      swarm_service_name: apps.swarm_service_name,
      cdn_mode: apps.cdn_mode,
      cdn_cache_ttl_s: apps.cdn_cache_ttl_s,
      cdn_cache_paths: apps.cdn_cache_paths,
      cdn_compression: apps.cdn_compression,
      cdn_image_optim: apps.cdn_image_optim,
      cdn_headers: apps.cdn_headers,
      cdn_external_provider: apps.cdn_external_provider,
    })
    .from(apps)
    .innerJoin(projects, eq(apps.project_id, projects.id))
    .where(eq(apps.id, appId))
    .limit(1)
  const app = rows[0]
  if (!app) throw new Error(`App not found: ${appId}`)

  const runtimePort = opts.runtimePort ?? app.runtime_port ?? 3000
  const hcPath = app.healthcheck_path ?? "/"
  const hcPort = app.healthcheck_port ?? runtimePort
  const replicas = Math.max(1, app.replicas ?? 1)
  const serviceName = app.swarm_service_name ?? runtimeServiceName(app)
  const agent = createAgentClient(
    opts.agentSocketPath ? { socketPath: opts.agentSocketPath } : {}
  )
  const caddy = new CaddyClient(opts.caddyBaseUrl)
  const createsService = !app.swarm_service_name
  let runtimeMutated = false
  let primaryRouteApplied = !app.domain

  try {
    logBus.publish(channel, `[swarm] ensuring single-node swarm`)
    await fenceDeploySideEffect()
    await grpcUnary<SwarmEnsureSingleNodeResponse>(
      agent.swarmEnsureSingleNode.bind(agent),
      singleNodeSwarmRequest()
    )

    const volumes = await listRuntimeAppVolumeMounts(db, appId, {
      ensureDirectories: true,
    })
    if (replicas > 1 && volumes.some((volume) => !volume.readOnly)) {
      throw new Error(
        "Cannot run more than one replica while the app has writable local volumes"
      )
    }

    await fenceDeploySideEffect()
    const network = await ensureProjectSwarmNetwork(db, app.project_id)
    const sharedAgent = getSharedAgent()
    await fenceDeploySideEffect()
    await ensureProjectDatabasesOnSwarmNetwork(
      db,
      app.project_id,
      network,
      sharedAgent
    )
    const resourceLimits = resolveResourceLimits(app)
    const containerEnv = {
      ...opts.env,
      PORT: String(runtimePort),
      PLOYDOK_RUNTIME_MODE: "swarm",
      PLOYDOK_SERVICE_NAME: serviceName,
    }

    const spec: SwarmServiceSpec = {
      name: serviceName,
      image: imageRef,
      env: containerEnv,
      labels: {
        "ploydok.kind": "app",
        "ploydok.app_id": appId,
        "ploydok.owner_id": app.owner_id,
        "ploydok.runtime": "swarm",
        "ploydok.deploy_token": currentDeployLease()?.token ?? "unfenced",
      },
      networks: [network],
      mounts: volumes.map((volume) => ({
        hostPath: volume.hostPath,
        containerPath: volume.mountPath,
        readOnly: volume.readOnly,
      })),
      resourceLimits,
      command: [],
      user: "",
      healthcheck: {
        test: healthcheckTest(hcPort, hcPath),
        intervalSeconds: app.healthcheck_interval_s ?? 5,
        timeoutSeconds: app.healthcheck_timeout_s ?? 3,
        retries: app.healthcheck_retries ?? 6,
        startPeriodSeconds: app.healthcheck_start_period_s ?? 30,
      },
      replicas,
      runtimePort,
      updateParallelism: app.update_parallelism ?? 1,
      updateDelaySeconds: app.update_delay_s ?? 10,
      updateMonitorSeconds: app.update_monitor_s ?? 30,
      updateOrder: app.update_order ?? "start-first",
      failureAction: app.failure_action ?? "rollback",
      stopGracePeriodSeconds: app.stop_grace_period_s ?? 10,
      restartCondition: "any",
    }

    if (!app.swarm_service_name) {
      logBus.publish(channel, `[swarm] creating service ${serviceName}`)
      await fenceDeploySideEffect()
      await grpcUnary<ServiceCreateResponse>(agent.serviceCreate.bind(agent), {
        spec,
        ...(opts.registryAuth ? { registryAuth: opts.registryAuth } : {}),
      })
      runtimeMutated = true
    } else {
      logBus.publish(channel, `[swarm] updating service image ${imageRef}`)
      await fenceDeploySideEffect()
      await grpcUnary<ServiceUpdateImageResponse>(
        agent.serviceUpdateImage.bind(agent),
        {
          serviceName,
          image: imageRef,
          spec,
          replicas,
          updateParallelism: spec.updateParallelism,
          updateDelaySeconds: spec.updateDelaySeconds,
          updateMonitorSeconds: spec.updateMonitorSeconds,
          updateOrder: spec.updateOrder,
          failureAction: spec.failureAction,
          ...(opts.registryAuth ? { registryAuth: opts.registryAuth } : {}),
        }
      )
      runtimeMutated = true
    }

    await opts.onHealthWait?.(true)
    try {
      await waitForServiceHealthy({
        agent,
        serviceName,
        replicas,
        channel,
        hasHealthcheck: Boolean(spec.healthcheck),
        expectUpdate: !createsService,
        repairBinding: true,
      })
    } finally {
      await opts.onHealthWait?.(false)
    }

    // A fresh overlay only exists locally once a workload task has joined it.
    // Attach the standalone ingress after Swarm advertises the app endpoints.
    await fenceDeploySideEffect()
    await ensureCaddyOnProjectNetwork(sharedAgent, network)

    if (app.domain) {
      await fenceDeploySideEffect()
      const routingBuildId = currentDeployLease()?.buildId
      const routeResult = await publishHealthyAppRoute({
        db, appId, hostname: app.domain,
        ...(routingBuildId ? { buildId: routingBuildId } : {}),
        getCurrentRouteHost: () => caddy.getRouteHost(appId),
        proxied: app.cdn_mode === "external",
        beforePersist: fenceDeploySideEffect,
        applyRoute: async () => {
          await fenceDeploySideEffect()
          await caddy.setUpstream(appId, app.domain!, {
            host: serviceName, port: runtimePort,
          }, { cdn: app })
        },
        afterRoute: async () => {
          const aliases = await syncAppDomainAliases({
            db, appId, caddy, upstream: { host: serviceName, port: runtimePort },
            beforeSideEffect: fenceDeploySideEffect,
          })
          if (aliases.errors.length) throw new Error("Alias routing requires attention")
        },
      })
      const routeApplied = routeResult.routeApplied
      primaryRouteApplied = routeApplied
      if (routeApplied) {
        await fenceDeploySideEffect()
        await purgeCloudflareForApp(db, appId)
      } else {
        logBus.publish(
          channel,
          `[swarm] service is healthy but its primary route requires DNS/TLS action`
        )
      }
    }

    await fenceDeploySideEffect()
    const appUpdates = await db
      .update(apps)
      .set({
        runtime_mode: "swarm",
        swarm_service_name: serviceName,
        container_id: null,
        status: "running",
        runtime_has_healthcheck: Boolean(spec.healthcheck),
        updated_at: new Date(),
      })
      .where(and(eq(apps.id, appId), currentDeployLeaseCondition()))
      .returning({ id: apps.id })
    if (!appUpdates[0]) {
      throw new DeployLeaseLostError(
        "lease changed before Swarm runtime commit"
      )
    }

    const result = { serviceName, runtimeRef: serviceName, routeApplied: primaryRouteApplied }
    if (opts.onLive) await opts.onLive(result)
    logBus.publish(channel, `[swarm] service live: ${serviceName}`)
    workerLog.info(
      { appId, serviceName, imageRef, replicas },
      "swarm deploy complete"
    )
    return result
  } catch (error) {
    if (runtimeMutated && createsService) {
      await runOwnedDeployReconciliation(() =>
        grpcUnary(agent.serviceRemove.bind(agent), { serviceName })
      ).catch((cleanupError) =>
        workerLog.error(
          { appId, serviceName, cleanupError },
          "swarm: partial service reconciliation failed"
        )
      )
    } else if (runtimeMutated && !(error instanceof SwarmRolloutError && error.automaticRollback)) {
      await runOwnedDeployReconciliation(async () => {
        await grpcUnary<ServiceRollbackResponse>(
          agent.serviceRollback.bind(agent),
          { serviceName }
        )
      }).catch((cleanupError) =>
        workerLog.error(
          { appId, serviceName, cleanupError },
          "swarm: service rollback reconciliation failed"
        )
      )
    }
    throw error
  } finally {
    agent.close()
  }
}

export async function scaleSwarmApp(appId: string, replicas: number, db: Db) {
  const rows = await db
    .select({
      service: apps.swarm_service_name,
      id: apps.id,
      build_method: apps.build_method,
      runtime_has_healthcheck: apps.runtime_has_healthcheck,
    })
    .from(apps)
    .where(eq(apps.id, appId))
    .limit(1)
  const app = rows[0]
  if (!app?.service) throw new Error(`App ${appId} has no Swarm service`)
  const agent = createAgentClient()
  try {
    await fenceDeploySideEffect()
    await grpcUnary(agent.serviceScale.bind(agent), {
      serviceName: app.service,
      replicas,
    })
    await waitForServiceHealthy({
      agent,
      serviceName: app.service,
      replicas,
      channel: `runtime:${appId}`,
      hasHealthcheck: app.runtime_has_healthcheck ?? app.build_method !== "compose",
      repairBinding: true,
    })
    await fenceDeploySideEffect()
    const updated = await db
      .update(apps)
      .set({ replicas, updated_at: new Date() })
      .where(and(eq(apps.id, appId), currentDeployLeaseCondition()))
      .returning({ id: apps.id })
    if (!updated[0]) {
      throw new DeployLeaseLostError("lease changed before Swarm scale commit")
    }
  } finally {
    agent.close()
  }
}

/**
 * Swarm removes a service immediately but shuts its task containers down
 * asynchronously (stop grace period). Anything that reuses the app's
 * resources afterwards (image removal, network teardown) must wait for the
 * containers to be gone, or Docker answers "image is being used".
 * `kind` must match the containers' `ploydok.kind` label: the agent filters on
 * it, so the wrong kind reads as "gone". Marketplace stacks are "service" and
 * carry their service id as `ploydok.app_id`.
 */
export async function waitForAppContainersGone(opts: {
  agent: Pick<AgentClient, "listContainers">
  appId: string
  serviceNames: readonly string[]
  kind?: "app" | "service"
  timeoutMs?: number
  pollMs?: number
}): Promise<{ gone: boolean; remaining: string[] }> {
  const deadline = Date.now() + (opts.timeoutMs ?? 45_000)
  const pollMs = opts.pollMs ?? 500
  for (;;) {
    const res = await grpcUnary<ListContainersResponse>(
      opts.agent.listContainers.bind(opts.agent),
      { kindFilter: opts.kind ?? "app" }
    )
    const remaining = res.containers
      .filter(
        (c) =>
          c.appId === opts.appId ||
          opts.serviceNames.some(
            (name) => c.name === name || c.name.startsWith(`${name}.`)
          )
      )
      .map((c) => c.name)
    if (remaining.length === 0) return { gone: true, remaining }
    if (Date.now() >= deadline) return { gone: false, remaining }
    await sleep(pollMs)
  }
}

export async function stopSwarmApp(appId: string, db: Db) {
  const rows = await db
    .select({
      service: apps.swarm_service_name,
      services: apps.swarm_service_names,
    })
    .from(apps)
    .where(eq(apps.id, appId))
    .limit(1)
  const names = [
    ...new Set(
      [rows[0]?.service, ...(rows[0]?.services ?? [])].filter(
        (name): name is string => Boolean(name)
      )
    ),
  ]
  const agent = createAgentClient()
  const caddy = new CaddyClient()
  try {
    for (const serviceName of names) {
      await grpcUnary(agent.serviceRemove.bind(agent), { serviceName })
    }
    try {
      // Once the service and its route are gone, a draining task must not
      // turn this intentional stop into a crash in the status reconciler.
      await caddy.removeUpstream(appId)
      await db
        .update(apps)
        .set({
          status: "stopped",
          swarm_service_name: null,
          swarm_service_names: null,
          container_id: null,
          updated_at: new Date(),
        })
        .where(eq(apps.id, appId))
    } finally {
      // Deletion still needs the containers gone before removing images.
      if (names.length > 0) {
        const wait = await waitForAppContainersGone({
          agent,
          appId,
          serviceNames: names,
        })
        if (!wait.gone) {
          workerLog.warn(
            { appId, remaining: wait.remaining },
            "swarm task containers still present after service removal"
          )
        }
      }
    }
  } finally {
    agent.close()
  }
}

export async function rollbackSwarmApp(
  appId: string,
  db: Db,
  targetBuildId?: string
) {
  const appRows = await db
    .select({
      service: apps.swarm_service_name,
      domain: apps.domain,
      cdn_mode: apps.cdn_mode,
      build_method: apps.build_method,
      runtime_has_healthcheck: apps.runtime_has_healthcheck,
      runtime_port: apps.runtime_port,
      replicas: apps.replicas,
      update_parallelism: apps.update_parallelism,
      update_delay_s: apps.update_delay_s,
      update_monitor_s: apps.update_monitor_s,
      update_order: apps.update_order,
      failure_action: apps.failure_action,
    })
    .from(apps)
    .where(eq(apps.id, appId))
    .limit(1)
  const app = appRows[0]
  if (!app?.service) throw new Error(`App ${appId} has no Swarm service`)

  const targets = await db.select({
    id: builds.id, image_tag: builds.image_tag, routing_domain: builds.routing_domain,
  }).from(builds).where(and(
    eq(builds.app_id, appId),
    ...(targetBuildId ? [eq(builds.id, targetBuildId)] : [inArray(builds.status, ["succeeded", "succeeded_with_warning"])]),
  )).orderBy(desc(builds.created_at)).limit(targetBuildId ? 1 : 2)
  const target = targets[targetBuildId ? 0 : 1]
  if (targetBuildId && !target) {
    throw new Error(`Rollback target not found for app ${appId}`)
  }
  const domain = target?.routing_domain ?? app.domain
  const agent = createAgentClient()
  let runtimeMutated = false
  let useNativeRollback = !target || !target.image_tag
  let nativeRollbackApplied = false
  try {
    if (useNativeRollback) {
      workerLog.info(
        { appId, serviceName: app.service },
        "swarm rollback: no historical image available, using native service rollback"
      )
      await fenceDeploySideEffect()
      runtimeMutated = true
      await grpcUnary<ServiceRollbackResponse>(
        agent.serviceRollback.bind(agent),
        { serviceName: app.service }
      )
      nativeRollbackApplied = true
    } else {
      if (!target?.image_tag) {
        throw new Error(`Rollback build ${target?.id ?? targetBuildId} has no image tag`)
      }
      try {
        await fenceDeploySideEffect()
        await grpcUnary(agent.serviceUpdateImage.bind(agent), {
          serviceName: app.service,
          image: target.image_tag,
          replicas: app.replicas ?? 1,
          updateParallelism: app.update_parallelism ?? 1,
          updateDelaySeconds: app.update_delay_s ?? 10,
          updateMonitorSeconds: app.update_monitor_s ?? 30,
          updateOrder: app.update_order ?? "start-first",
          failureAction: app.failure_action ?? "rollback",
        })
        runtimeMutated = true
      } catch (error) {
        if (!isUnavailableRollbackImage(error)) throw error
        workerLog.warn(
          { appId, serviceName: app.service, image: target.image_tag },
          "swarm rollback: historical image unavailable, using native service rollback"
        )
        useNativeRollback = true
        await fenceDeploySideEffect()
        runtimeMutated = true
        await grpcUnary<ServiceRollbackResponse>(
          agent.serviceRollback.bind(agent),
          { serviceName: app.service }
        )
        nativeRollbackApplied = true
      }
    }
    const hasHealthcheck =
      app.runtime_has_healthcheck ?? app.build_method !== "compose"
    try {
      await waitForServiceHealthy({
        agent,
        serviceName: app.service,
        replicas: app.replicas ?? 1,
        channel: `runtime:${appId}`,
        hasHealthcheck,
        failOnUnavailableImage: !useNativeRollback,
        expectUpdate: !useNativeRollback,
        nativeRollback: useNativeRollback,
      })
    } catch (error) {
      if (
        useNativeRollback ||
        !(error instanceof UnavailableRollbackImageError)
      ) {
        throw error
      }
      workerLog.warn(
        { appId, serviceName: app.service },
        "swarm rollback: task reported unavailable historical image, using native service rollback"
      )
      useNativeRollback = true
      await fenceDeploySideEffect()
      runtimeMutated = true
      await grpcUnary<ServiceRollbackResponse>(
        agent.serviceRollback.bind(agent),
        { serviceName: app.service }
      )
      nativeRollbackApplied = true
      await waitForServiceHealthy({
        agent,
        serviceName: app.service,
        replicas: app.replicas ?? 1,
        channel: `runtime:${appId}`,
        hasHealthcheck,
        nativeRollback: true,
      })
    }
    if (domain) {
      await withDomainLock(db, domain, async (tx, hostname) => {
        await assertDomainAvailable(tx, hostname, { excludeAppId: appId })
      })
      const caddy = new CaddyClient()
      const upstream = { host: app.service, port: app.runtime_port ?? 3000 }
      const routeResult = await publishHealthyAppRoute({
        db, appId, hostname: domain,
        getCurrentRouteHost: () => caddy.getRouteHost(appId),
        proxied: app.cdn_mode === "external",
        beforePersist: fenceDeploySideEffect,
        applyRoute: async () => {
          await fenceDeploySideEffect()
          await caddy.setUpstream(appId, domain, upstream)
        },
        afterRoute: async () => {
          const aliases = await syncAppDomainAliases({ db, appId, caddy, upstream, beforeSideEffect: fenceDeploySideEffect })
          if (aliases.errors.length) throw new Error("Alias routing requires attention")
        },
      })
      const routeApplied = routeResult.routeApplied
      if (!routeApplied) {
        logBus.publish(
          `runtime:${appId}`,
          `[swarm] rollback service is healthy but its primary route requires DNS/TLS action`
        )
      }
    }
    await fenceDeploySideEffect()
    await db.update(apps).set({
      ...(domain
        ? {
            domain,
            domain_source: classifyAppDomainWithInstanceBase(domain),
          }
        : {}),
      status: "running",
      updated_at: new Date(),
    })
      .where(and(eq(apps.id, appId), currentDeployLeaseCondition()))
  } catch (error) {
    if (runtimeMutated && (!useNativeRollback || nativeRollbackApplied) &&
      !(error instanceof SwarmRolloutError && error.automaticRollback)) {
      await runOwnedDeployReconciliation(async () => {
        await grpcUnary<ServiceRollbackResponse>(
          agent.serviceRollback.bind(agent),
          { serviceName: app.service }
        )
      }).catch((cleanupError) =>
        workerLog.error(
          { appId, serviceName: app.service, cleanupError },
          "swarm rollback: failed to restore the previous service snapshot"
        )
      )
    }
    throw error
  } finally {
    agent.close()
  }
}

export async function listSwarmTasks(appId: string, db: Db) {
  const rows = await db
    .select({ service: apps.swarm_service_name, replicas: apps.replicas })
    .from(apps)
    .where(eq(apps.id, appId))
    .limit(1)
  const app = rows[0]
  if (!app?.service) return []
  const agent = createAgentClient()
  try {
    const result = await grpcUnary<ListServiceTasksResponse>(
      agent.listServiceTasks.bind(agent),
      { serviceName: app.service, includeHistory: true }
    )
    // The agent returns newest first. After rollback, the newest task in a
    // slot may be the stopped replacement, with the original still serving.
    const active = (task: SwarmTaskSnapshot) =>
      task.matchesServiceSpec && task.desiredState === "running" && task.running
    const slots = new Map<number, SwarmTaskSnapshot>()
    for (const task of result.tasks) {
      const latest = slots.get(task.slot)
      if (!latest || (!active(latest) && active(task))) slots.set(task.slot, task)
    }
    // Swarm retains failed tasks even for slots removed by a scale-down.
    // Keep failures visible while the service is short of active replicas.
    const current = [...slots.values()]
    const represented = current.filter(active).length >= app.replicas
    const visible = represented
      ? current.filter((task) => task.running || task.desiredState !== "shutdown")
      : current
    // Keep the agent-only binding state off the public runtime response.
    return visible.map(({ serviceBinding, ...task }) => {
      if (serviceBinding === "missing") return {
        ...task, healthStatus: "unhealthy",
        error: task.error || "Swarm endpoint missing from service discovery",
      }
      if (serviceBinding === "pending" && task.healthStatus === "healthy") {
        return { ...task, healthStatus: "starting" }
      }
      return task
    })
  } finally {
    agent.close()
  }
}

export async function loadRuntimeEnv(db: Db, appId: string) {
  return buildEnvForDeploy(db, appId, "prod", "runtime")
}
