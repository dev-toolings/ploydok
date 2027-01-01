// SPDX-License-Identifier: AGPL-3.0-only
//
// Swarm runtime runner for app-level load balancing.

import * as grpc from "@grpc/grpc-js"
import { and, desc, eq, inArray, isNull, or } from "drizzle-orm"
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
import type { BuildRelease, Db } from "@ploydok/db"
import { createAgentClient } from "../agent/client.js"
import { isAlreadyExists, toAgentError } from "../agent/errors.js"
import { singleNodeSwarmRequest } from "../agent/swarm-init.js"
import { appRouteMiddlewares } from "../caddy/app-middlewares.js"
import { CaddyClient } from "../caddy/client.js"
import {
  publishHealthyAppRoute,
  removeAppRoutes,
  syncAppDomainAliases,
} from "../domains/routing.js"
import { ensureCaddyOnProjectNetwork } from "../caddy/attachment.js"
import { getSharedAgent } from "../debug/singletons.js"
import { listRuntimeAppVolumeMounts } from "../services/app-volumes.js"
import { openComposeSource, releaseSettings } from "../services/release.js"
import { runtimeContainerNameCandidates } from "../services/runtime-containers.js"
import {
  ensureProjectDatabasesOnSwarmNetwork,
  ensureProjectSwarmNetwork,
} from "../services/projects.js"
import { purgeAppCaches } from "../caddy/purge.js"
import {
  planComposeSwarmDeploy,
  removeComposeSwarmServices,
  swarmAgentFromGrpc,
} from "./compose-swarm.js"
import { caddyStaticRootForApp, currentStaticRelease } from "./handlers/build-static.js"
import { logBus } from "./log-bus.js"
import { workerLog } from "./logger.js"
import { buildEnvForDeploy } from "../secrets/resolver.js"
import { classifyAppDomainWithInstanceBase } from "../domains/app-domain.js"
import { PLANS } from "@ploydok/shared"
import type { PlanName } from "@ploydok/shared"
import { healthcheckTest } from "./healthcheck-shell.js"
import { stopContainer, stoppedUnlessDeleting } from "./runner.js"
import {
  currentDeployLease,
  currentDeployLeaseCondition,
  DeployLeaseLostError,
  fenceDeploySideEffect,
  runOwnedDeployReconciliation,
} from "./app-deploy-lock.js"

const DEFAULT_TASK_POLL_MS = 2_000
const DEFAULT_TASK_TIMEOUT_MS = 180_000
const DEFAULT_START_PERIOD_S = 30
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

export function runtimeServiceName(app: { id: string; slug: string }): string {
  const slug = app.slug
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 36)
  const token = app.id
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "")
    .slice(0, 10)
    // Swarm names are DNS labels, which cannot end with a hyphen.
    .replace(/-+$/, "")
  return `ploydok-app-${slug || "app"}-${token}`
}

export function resolveResourceLimits(row: {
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

/**
 * Longest a rollout that honours the app's own settings can take. Swarm waits
 * for each batch to become healthy, then for the delay, and watches the last
 * batch during the monitor window.
 */
export function rolloutTimeoutMs(input: {
  replicas: number
  parallelism: number
  delayS: number
  monitorS: number
  stopGraceS: number
  startPeriodS: number
  intervalS: number
  retries: number
}): number {
  const batches = Math.ceil(input.replicas / Math.max(1, input.parallelism))
  const batchS =
    input.startPeriodS +
    input.intervalS * input.retries +
    input.stopGraceS +
    input.delayS
  return Math.max(
    DEFAULT_TASK_TIMEOUT_MS,
    (batches * batchS + input.monitorS) * 1_000
  )
}

/** Swarm equivalent of the Docker restart policy stored on the app. */
export function swarmRestartCondition(
  policy: string | null | undefined
): "none" | "on-failure" | "any" {
  if (policy === "no") return "none"
  return policy === "on-failure" ? "on-failure" : "any"
}

/** Two writers on one local volume corrupt it, so such an app has one replica. */
export class SingleReplicaVolumeError extends Error {
  readonly code = "VOLUME_SINGLE_REPLICA"
  constructor(
    message = "Cannot run more than one replica while the app has writable local volumes"
  ) {
    super(message)
    this.name = "SingleReplicaVolumeError"
  }
}

export async function assertReplicasAllowed(
  db: Db,
  appId: string,
  replicas: number
): Promise<void> {
  if (replicas <= 1) return
  const volumes = await listRuntimeAppVolumeMounts(db, appId)
  if (volumes.some((volume) => !volume.readOnly)) {
    throw new SingleReplicaVolumeError()
  }
  // The online build, else the newest success for apps that never recorded it.
  const [online] = await db
    .select({ release: builds.release, build_method: builds.build_method })
    .from(builds)
    .innerJoin(apps, eq(apps.id, builds.app_id))
    .where(
      and(
        eq(builds.app_id, appId),
        or(
          eq(builds.id, apps.current_build_id),
          and(
            isNull(apps.current_build_id),
            inArray(builds.status, ["succeeded", "succeeded_with_warning"])
          )
        )
      )
    )
    .orderBy(desc(builds.created_at))
    .limit(1)
  if (online?.build_method !== "compose") return
  if (!online.release?.composeSource) {
    throw new SingleReplicaVolumeError(
      "This Compose stack was deployed before its volumes were recorded. Deploy it again before adding replicas."
    )
  }
  const compose = await openComposeSource(online.release.composeSource)
  const plan = planComposeSwarmDeploy({
    compose,
    kindToken: "release",
    network: "release",
    labels: {},
  })
  if (plan.services.some((service) => service.mounts.some((m) => !m.readOnly))) {
    throw new SingleReplicaVolumeError()
  }
}

type StandaloneOwner = {
  id: string
  slug: string
  runtime_mode: string | null
  container_id: string | null
}

/** The standalone blue/green containers older versions ran outside Swarm. */
async function listStandaloneContainers(
  agent: InstanceType<typeof AgentClient>,
  app: StandaloneOwner
) {
  const names = new Set([
    ...runtimeContainerNameCandidates(app, "blue"),
    ...runtimeContainerNameCandidates(app, "green"),
  ])
  if (app.runtime_mode === "docker" && app.container_id) {
    names.add(app.container_id)
  }
  const { containers } = await grpcUnary<ListContainersResponse>(
    agent.listContainers.bind(agent),
    { kindFilter: "app" }
  )
  return containers.filter(
    (container) =>
      container.appId === app.id &&
      (names.has(container.name) || names.has(container.id))
  )
}

/** They keep a second copy of the app alive next to the service. */
async function removeStandaloneContainers(
  agent: InstanceType<typeof AgentClient>,
  app: StandaloneOwner
): Promise<void> {
  for (const container of await listStandaloneContainers(agent, app)) {
    await fenceDeploySideEffect()
    await stopContainer(agent, container.name, true)
  }
}

/**
 * The app was a Compose stack before: only its entrypoint name was reused. The
 * row keeps the names until the services are gone, so a failure is retried.
 */
async function removeFormerComposeServices(
  db: Db,
  agent: InstanceType<typeof AgentClient>,
  appId: string,
  names: string[]
): Promise<void> {
  await fenceDeploySideEffect()
  await removeComposeSwarmServices(swarmAgentFromGrpc(agent), names, true)
  await db
    .update(apps)
    .set({ swarm_service_names: null })
    .where(and(eq(apps.id, appId), currentDeployLeaseCondition()))
}

function isUnavailableImage(error: unknown): boolean {
  const agentError = toAgentError(error)
  const detail = `${agentError.details} ${agentError.message}`.toLowerCase()
  return /manifest unknown|manifest .*not found|no such image|image .*not found|not found.*image|pull access denied|repository .*does not exist|failed to resolve source metadata/.test(
    detail
  )
}

export class UnavailableImageError extends Error {
  constructor(image: string, detail: string) {
    super(
      `Image ${image} is no longer available, so nothing was changed: ${detail}`
    )
    this.name = "UnavailableImageError"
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
    automaticRollback = state.startsWith("rollback_")
    if (state === "paused" || automaticRollback) {
      failure = `update ${state}${last.updateMessage ? `: ${last.updateMessage}` : ""}`
      break
    }
    if (opts.failOnUnavailableImage) {
      const unavailableTask = last.tasks.find(
        (task) => task.matchesServiceSpec === true && task.error && isUnavailableImage(task.error)
      )
      if (unavailableTask) {
        throw new UnavailableImageError(unavailableTask.image, unavailableTask.error)
      }
    }
    const healthy = new Set(last.tasks.filter((task) =>
      task.matchesServiceSpec === true &&
      task.desiredState === "running" &&
      taskIsHealthy(task, opts.hasHealthcheck ?? true)
    ).map((task) => task.slot))
    const completed =
      state === "completed" || (!opts.expectUpdate && state === "")
    if (completed && healthy.size >= opts.replicas) return last
    // Swarm treats a stopped task during its update monitor as a rollout
    // failure and may roll back the entire service. Require two consecutive
    // missing reports for the same task after that monitor has finished.
    if (!completed) {
      unbound.clear()
    } else if (opts.repairBinding) {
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
        // Callers repair only restart_condition=any services: Swarm schedules a
        // new task without changing the service or its rollback target.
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

/**
 * How to put back the routes of an app, aliases included, after a switch that
 * could not finish. Null when what is served now cannot be told.
 */
export async function captureAppRoute(
  db: Db,
  caddy: CaddyClient,
  appId: string,
  online: boolean
): Promise<(() => Promise<void>) | null> {
  const [upstream, host] = await Promise.all([
    caddy.getUpstream(appId),
    caddy.getRouteHost(appId),
  ])
  if (!online && !upstream && !host) return () => removeAppRoutes(db, appId, caddy)
  if (!host) return null
  // The app was a static site until this deployment.
  const site = !upstream && !online && (await currentStaticRelease(appId))
  if (!upstream && !site) return null
  return async () => {
    const middlewares = await appRouteMiddlewares(db, appId)
    let target: Pick<Parameters<typeof syncAppDomainAliases>[0], "upstream" | "static">
    if (upstream) {
      await caddy.setUpstream(appId, host, upstream, middlewares)
      target = { upstream }
    } else {
      const [app] = await db
        .select({ spaFallback: apps.static_spa_fallback })
        .from(apps)
        .where(eq(apps.id, appId))
        .limit(1)
      const files = {
        root: caddyStaticRootForApp(appId),
        spaFallback: app?.spaFallback ?? true,
      }
      await caddy.upsertStaticRoute({ appId, host, ...files, middlewares })
      target = { static: files }
    }
    const aliases = await syncAppDomainAliases({ db, appId, caddy, ...target, middlewares })
    if (aliases.errors.length) throw new Error("Alias routing requires attention")
  }
}

export interface RunSwarmDeployOptions {
  appId: string
  imageRef: string
  env: Record<string, string>
  db: Db
  agentSocketPath?: string
  caddyBaseUrl?: string
  registryAuth?: { username: string; password: string }
  /** Settings the image was released with. The app row is used without it. */
  release?: BuildRelease | null
  /** Hostname restored with the release. The app keeps its own without it. */
  hostname?: string
  /** Report a missing image as such and keep the current version online. */
  requireImage?: boolean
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
      restart_policy: apps.restart_policy,
      runtime_mode: apps.runtime_mode,
      container_id: apps.container_id,
      swarm_service_name: apps.swarm_service_name,
      swarm_service_names: apps.swarm_service_names,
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
  const row = rows[0]
  if (!row) throw new Error(`App not found: ${appId}`)
  const app = releaseSettings(row, opts.release)
  const domain = opts.hostname ?? app.domain

  const runtimePort = app.runtime_port ?? 3000
  const hcPath = app.healthcheck_path ?? "/"
  const hcPort = app.healthcheck_port ?? runtimePort
  const replicas = Math.max(1, app.replicas ?? 1)
  const serviceName = app.swarm_service_name ?? runtimeServiceName(app)
  const agent = createAgentClient(
    opts.agentSocketPath ? { socketPath: opts.agentSocketPath } : {}
  )
  const caddy = new CaddyClient(opts.caddyBaseUrl)
  // Without a recorded service nothing is online: a failure removes what this
  // deployment created or adopted.
  const createsService = !app.swarm_service_name
  let updatesService = !createsService
  let runtimeMutated = false
  let primaryRouteApplied = !domain
  let restoreRoute: (() => Promise<void>) | null = null
  const paused: string[] = []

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
      throw new SingleReplicaVolumeError()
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
    // Start-first would run the old and the new version on the same files.
    const writesFiles = volumes.some((volume) => !volume.readOnly)
    const updateOrder = writesFiles
      ? "stop-first"
      : (app.update_order ?? "start-first")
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
        // Creation stored 0 for "not set" and nothing tells it from a chosen
        // 0. The period only delays failures: a healthy app is ready at once.
        startPeriodSeconds:
          app.healthcheck_start_period_s || DEFAULT_START_PERIOD_S,
      },
      replicas,
      runtimePort,
      updateParallelism: app.update_parallelism ?? 1,
      updateDelaySeconds: app.update_delay_s ?? 10,
      updateMonitorSeconds: app.update_monitor_s ?? 30,
      updateOrder,
      failureAction: app.failure_action ?? "rollback",
      stopGracePeriodSeconds: app.stop_grace_period_s ?? 10,
      restartCondition: swarmRestartCondition(app.restart_policy),
    }

    const registryAuth = opts.registryAuth
      ? { registryAuth: opts.registryAuth }
      : {}
    // Swarm only orders the tasks of one service. A container of the former
    // engine writes to the same files.
    if (writesFiles) {
      for (const { name, status } of await listStandaloneContainers(agent, row)) {
        // Starting and unhealthy containers write too.
        if (status === "stopped") continue
        await fenceDeploySideEffect()
        paused.push(name)
        await grpcUnary(agent.containerStop.bind(agent), {
          containerId: name,
          timeoutSeconds: spec.stopGracePeriodSeconds,
        })
      }
    }
    try {
      if (createsService) {
        logBus.publish(channel, `[swarm] creating service ${serviceName}`)
        await fenceDeploySideEffect()
        try {
          await grpcUnary<ServiceCreateResponse>(
            agent.serviceCreate.bind(agent),
            { spec, ...registryAuth }
          )
          runtimeMutated = true
        } catch (error) {
          if (!isAlreadyExists(toAgentError(error))) throw error
          // The name embeds the app id: an earlier deployment created this
          // service and stopped before recording it.
          logBus.publish(channel, `[swarm] adopting service ${serviceName}`)
          updatesService = true
        }
      }
      if (updatesService) {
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
            ...registryAuth,
          }
        )
        runtimeMutated = true
      }
    } catch (error) {
      if (!opts.requireImage || !isUnavailableImage(error)) throw error
      throw new UnavailableImageError(imageRef, toAgentError(error).message)
    }

    await opts.onHealthWait?.(true)
    try {
      await waitForServiceHealthy({
        agent,
        serviceName,
        replicas,
        channel,
        hasHealthcheck: Boolean(spec.healthcheck),
        expectUpdate: updatesService,
        repairBinding: spec.restartCondition === "any",
        failOnUnavailableImage: opts.requireImage ?? false,
        timeoutMs: rolloutTimeoutMs({
          replicas,
          parallelism: spec.updateParallelism,
          delayS: spec.updateDelaySeconds,
          monitorS: spec.updateMonitorSeconds,
          stopGraceS: spec.stopGracePeriodSeconds,
          startPeriodS: spec.healthcheck!.startPeriodSeconds,
          intervalS: spec.healthcheck!.intervalSeconds,
          retries: spec.healthcheck!.retries,
        }),
      })
    } finally {
      await opts.onHealthWait?.(false)
    }

    // A fresh overlay only exists locally once a workload task has joined it.
    // Attach the standalone ingress after Swarm advertises the app endpoints.
    await fenceDeploySideEffect()
    await ensureCaddyOnProjectNetwork(sharedAgent, network)

    if (domain) {
      await fenceDeploySideEffect()
      const routingBuildId = currentDeployLease()?.buildId
      const routeResult = await publishHealthyAppRoute({
        db, appId, hostname: domain,
        ...(routingBuildId ? { buildId: routingBuildId } : {}),
        getCurrentRouteHost: () => caddy.getRouteHost(appId),
        proxied: app.cdn_mode === "external",
        beforePersist: fenceDeploySideEffect,
        applyRoute: async () => {
          await fenceDeploySideEffect()
          restoreRoute = await captureAppRoute(db, caddy, appId, !createsService)
          await caddy.setUpstream(appId, domain, {
            host: serviceName, port: runtimePort,
          }, await appRouteMiddlewares(db, appId))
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
        await purgeAppCaches(db, appId, caddy)
      } else {
        logBus.publish(
          channel,
          `[swarm] service is healthy but its primary route requires DNS/TLS action`
        )
      }
    }

    await fenceDeploySideEffect()
    const lease = currentDeployLease()
    const appUpdates = await db
      .update(apps)
      .set({
        ...(opts.hostname
          ? {
              domain: opts.hostname,
              domain_source: classifyAppDomainWithInstanceBase(opts.hostname),
            }
          : {}),
        runtime_mode: "swarm",
        // The lease is held by the build that this puts online.
        ...(lease ? { current_build_id: lease.buildId } : {}),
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
    if (row.swarm_service_names) {
      await removeFormerComposeServices(
        db,
        agent,
        appId,
        row.swarm_service_names.filter((name) => name !== serviceName)
      ).catch((cleanupError) =>
        workerLog.warn(
          { appId, err: cleanupError },
          "swarm: former Compose services removal failed"
        )
      )
    }
    if (primaryRouteApplied || paused.length > 0) {
      // The service already serves the traffic: a leftover is retried by the
      // next deployment, restart or stop.
      await removeStandaloneContainers(agent, row).catch((cleanupError) =>
        workerLog.warn(
          { appId, err: cleanupError },
          "swarm: standalone container removal failed"
        )
      )
    }
    logBus.publish(channel, `[swarm] service live: ${serviceName}`)
    workerLog.info(
      { appId, serviceName, imageRef, replicas },
      "swarm deploy complete"
    )
    return result
  } catch (error) {
    if (restoreRoute) {
      await runOwnedDeployReconciliation(restoreRoute).catch((cleanupError) =>
        workerLog.error(
          { appId, serviceName, cleanupError },
          "swarm: previous route could not be restored"
        )
      )
    }
    if (runtimeMutated && createsService) {
      await runOwnedDeployReconciliation(() =>
        grpcUnary(agent.serviceRemove.bind(agent), { serviceName })
      ).catch((cleanupError) =>
        workerLog.error(
          { appId, serviceName, cleanupError },
          "swarm: partial service reconciliation failed"
        )
      )
    } else if (
      runtimeMutated &&
      !(error instanceof SwarmRolloutError && error.automaticRollback) &&
      // "pause" and "continue" only keep a rollout that failed on its own. A
      // rollback, a restart or a failure after the rollout is always undone.
      (opts.requireImage ||
        (app.failure_action ?? "rollback") === "rollback" ||
        !(error instanceof SwarmRolloutError))
    ) {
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
    if (createsService && paused.length > 0) {
      await runOwnedDeployReconciliation(async () => {
        // The service was removed above, but its task may still be writing.
        const { gone } = await waitForServiceContainersGone(agent, serviceName)
        if (!gone) throw new Error(`tasks of ${serviceName} are still running`)
        for (const containerId of paused) {
          await grpcUnary(agent.containerStart.bind(agent), { containerId })
        }
      }).catch((cleanupError) =>
        workerLog.error(
          { appId, paused, cleanupError },
          "swarm: previous container could not be started again"
        )
      )
    }
    throw error
  } finally {
    agent.close()
  }
}

/** The former container carries the same app id: match by service name only. */
const waitForServiceContainersGone = (
  agent: Pick<AgentClient, "listContainers">,
  serviceName: string
) => waitForAppContainersGone({ agent, appId: "", serviceNames: [serviceName] })

export async function scaleSwarmApp(appId: string, replicas: number, db: Db) {
  const rows = await db
    .select({
      service: apps.swarm_service_name,
      id: apps.id,
      build_method: apps.build_method,
      runtime_has_healthcheck: apps.runtime_has_healthcheck,
      restart_policy: apps.restart_policy,
      update_monitor_s: apps.update_monitor_s,
      stop_grace_period_s: apps.stop_grace_period_s,
      healthcheck_interval_s: apps.healthcheck_interval_s,
      healthcheck_retries: apps.healthcheck_retries,
      healthcheck_start_period_s: apps.healthcheck_start_period_s,
    })
    .from(apps)
    .where(eq(apps.id, appId))
    .limit(1)
  const app = rows[0]
  if (!app?.service) throw new Error(`App ${appId} has no Swarm service`)
  await assertReplicasAllowed(db, appId, replicas)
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
      repairBinding: swarmRestartCondition(app.restart_policy) === "any",
      // Swarm starts every missing replica at once when it scales.
      timeoutMs: rolloutTimeoutMs({
        replicas,
        parallelism: replicas,
        delayS: 0,
        monitorS: app.update_monitor_s ?? 30,
        stopGraceS: app.stop_grace_period_s ?? 10,
        startPeriodS: app.healthcheck_start_period_s || DEFAULT_START_PERIOD_S,
        intervalS: app.healthcheck_interval_s ?? 5,
        retries: app.healthcheck_retries ?? 6,
      }),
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
      id: apps.id,
      slug: apps.slug,
      runtime_mode: apps.runtime_mode,
      container_id: apps.container_id,
      service: apps.swarm_service_name,
      services: apps.swarm_service_names,
    })
    .from(apps)
    .where(eq(apps.id, appId))
    .limit(1)
  const app = rows[0]
  if (!app) throw new Error(`App not found: ${appId}`)
  const names = [
    ...new Set(
      [app.service, ...(app.services ?? [])].filter(
        (name): name is string => Boolean(name)
      )
    ),
  ]
  const agent = createAgentClient()
  const caddy = new CaddyClient()
  try {
    for (const serviceName of names) {
      await fenceDeploySideEffect()
      await grpcUnary(agent.serviceRemove.bind(agent), { serviceName })
    }
    // A leftover still answers requests, so the app is not stopped until it is
    // gone. The recorded names stay in place for the retry.
    await removeStandaloneContainers(agent, app)
    try {
      // Once the service and its route are gone, a draining task must not
      // turn this intentional stop into a crash in the status reconciler.
      await removeAppRoutes(db, appId, caddy)
      await db
        .update(apps)
        .set({
          status: stoppedUnlessDeleting,
          swarm_service_name: null,
          swarm_service_names: null,
          container_id: null,
          updated_at: new Date(),
        })
        .where(and(eq(apps.id, appId), currentDeployLeaseCondition()))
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
