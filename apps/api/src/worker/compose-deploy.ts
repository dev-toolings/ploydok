// SPDX-License-Identifier: AGPL-3.0-only
//
// Puts a Compose file online for an app. Deploy, restart and rollback all go
// through here, so a redeploy updates the running services in place.
import { and, eq } from "drizzle-orm"
import { apps, builds, projects } from "@ploydok/db"
import type { Db } from "@ploydok/db"
import type {
  AgentClient,
  ListServiceTasksResponse,
  ServiceRollbackResponse,
  ServiceUpdateImageResponse,
} from "@ploydok/agent-proto"
import { createAgentClient } from "../agent/client.js"
import { isAlreadyExists, isNotFound, toAgentError } from "../agent/errors.js"
import { appRouteMiddlewares } from "../caddy/app-middlewares.js"
import { ensureCaddyOnProjectNetwork } from "../caddy/attachment.js"
import { CaddyClient } from "../caddy/client.js"
import { purgeAppCaches } from "../caddy/purge.js"
import { getSharedAgent } from "../debug/singletons.js"
import { publishHealthyAppRoute, syncAppDomainAliases } from "../domains/routing.js"
import { buildEnvForDeploy } from "../secrets/resolver.js"
import { openComposeSource, platformEnv } from "../services/release.js"
import { ensureProjectSwarmNetwork } from "../services/projects.js"
import {
  currentDeployLease,
  currentDeployLeaseCondition,
  DeployCancelledError,
  DeployLeaseLostError,
  fenceDeploySideEffect,
  runOwnedDeployReconciliation,
} from "./app-deploy-lock.js"
import {
  DEFAULT_DEPENDENCY_WAIT_TIMEOUT_MS,
  grpcUnary,
  planComposeSwarmDeploy,
  plannedServiceToSpec,
  swarmAgentFromGrpc,
  waitForSwarmServiceCondition,
  type PlannedComposeStack,
  type PlannedSwarmService,
} from "./compose-swarm.js"
import { workerLog } from "./logger.js"
import {
  captureAppRoute,
  describeTasks,
  resolveResourceLimits,
  waitForServiceHealthy,
} from "./swarm-runner.js"

const APPLY_TIMEOUT_MS = 330_000
const STAYS_UP_TIMEOUT_MS = 120_000

type Client = InstanceType<typeof AgentClient>
type Limits = ReturnType<typeof resolveResourceLimits>
type Change = { name: string; updated: boolean }
type Timing = { pollMs?: number; stableMs?: number; timeoutMs?: number }

export interface ComposeReleaseResult {
  serviceNames: string[]
  entrypoint: { name: string; port: number } | null
  runtimeRef: string
}

function hasHealthcheck(service: PlannedSwarmService): boolean {
  return Boolean(service.healthcheck && service.healthcheck.test[0] !== "NONE")
}

function hasWritableMount(service: PlannedSwarmService): boolean {
  return service.mounts.some((mount) => !mount.readOnly)
}

/** Services that must finish, such as a migration, instead of staying up. */
function jobNames(plan: PlannedComposeStack): Set<string> {
  return new Set(
    plan.services.flatMap((service) =>
      Object.entries(service.dependsOnConditions ?? {})
        .filter(([, condition]) => condition === "service_completed_successfully")
        .map(([name]) => name)
    )
  )
}

function serviceSpec(service: PlannedSwarmService, limits: Limits, job: boolean) {
  const base = plannedServiceToSpec(service)
  return {
    ...base,
    // Like single-image apps: the token makes Swarm start new tasks even when
    // the definition is unchanged, which is what a restart needs.
    labels: {
      ...service.labels,
      "ploydok.deploy_token": currentDeployLease()?.token ?? "unfenced",
    },
    resourceLimits: limits,
    updateParallelism: 1,
    updateDelaySeconds: 10,
    updateMonitorSeconds: 30,
    // Two copies of a database on the same files would corrupt them.
    updateOrder: hasWritableMount(service) ? "stop-first" : "start-first",
    // Swarm counts a task that exits as a failed update, even with code 0. For
    // the others, pause: the whole stack is rolled back together below, and an
    // automatic rollback would be undone by that explicit one.
    failureAction: job ? "continue" : "pause",
  }
}

async function applyService(
  client: Client,
  service: PlannedSwarmService,
  spec: ReturnType<typeof serviceSpec>,
  known: boolean
): Promise<Change> {
  const create = async (): Promise<Change> => {
    await swarmAgentFromGrpc(client).serviceCreate({ spec })
    return { name: service.name, updated: false }
  }
  const update = async (): Promise<Change> => {
    await grpcUnary<ServiceUpdateImageResponse>(
      client.serviceUpdateImage.bind(client),
      {
        serviceName: service.name,
        image: service.image,
        spec,
        replicas: service.replicas,
        updateParallelism: spec.updateParallelism,
        updateDelaySeconds: spec.updateDelaySeconds,
        updateMonitorSeconds: spec.updateMonitorSeconds,
        updateOrder: spec.updateOrder,
        failureAction: spec.failureAction,
      },
      APPLY_TIMEOUT_MS
    )
    return { name: service.name, updated: true }
  }
  try {
    return await (known ? update() : create())
  } catch (error) {
    const agentError = toAgentError(error)
    // The name carries the app id, so an existing service is this app's own,
    // left by an attempt that stopped before the app row was written.
    if (!known && isAlreadyExists(agentError)) return update()
    if (known && isNotFound(agentError)) return create()
    throw error
  }
}

async function naming<T>(composeName: string, action: () => Promise<T>): Promise<T> {
  try {
    return await action()
  } catch (error) {
    if (
      error instanceof Error &&
      !(error instanceof DeployLeaseLostError) &&
      !(error instanceof DeployCancelledError)
    ) {
      error.message = `Compose service "${composeName}" failed to start: ${error.message}`
    }
    throw error
  }
}

/** Without a health check, one running snapshot can be a task about to crash. */
async function waitUntilStaysUp(
  client: Client,
  service: PlannedSwarmService,
  timing: Timing
): Promise<void> {
  const deadline = Date.now() + (timing.timeoutMs ?? STAYS_UP_TIMEOUT_MS)
  let since = 0
  let seen: string | null = null
  for (;;) {
    await fenceDeploySideEffect()
    const { tasks } = await grpcUnary<ListServiceTasksResponse>(
      client.listServiceTasks.bind(client),
      { serviceName: service.name, includeHistory: true }
    )
    const up = tasks.filter(
      (task) =>
        task.matchesServiceSpec && task.desiredState === "running" && task.running
    )
    const current =
      up.length >= service.replicas
        ? up.map((task) => task.containerId).sort().join()
        : null
    if (current === null || current !== seen) {
      seen = current
      since = Date.now()
    } else if (Date.now() - since >= (timing.stableMs ?? 10_000)) {
      return
    }
    if (Date.now() >= deadline) {
      throw new Error(`it keeps restarting: ${describeTasks(tasks)}`)
    }
    await new Promise((resolve) => setTimeout(resolve, timing.pollMs ?? 2_000))
  }
}

function rolloutTimeoutMs(service: PlannedSwarmService): number {
  const check = service.healthcheck
  const healthS =
    (check?.startPeriodSeconds ?? 10) +
    ((check?.intervalSeconds ?? 5) + (check?.timeoutSeconds ?? 3)) *
      (check?.retries ?? 6)
  // Delay and monitor windows of serviceSpec, for each replica in turn.
  return Math.max(
    DEFAULT_DEPENDENCY_WAIT_TIMEOUT_MS,
    (healthS + 40) * service.replicas * 1_000
  )
}

/** `changes` is filled as services change, so the caller can undo a failure. */
async function applyStack(opts: {
  client: Client
  plan: PlannedComposeStack
  known: ReadonlySet<string>
  limits: Limits
  channel: string
  onLog: (line: string) => void
  timing: Timing
  changes: Change[]
}): Promise<void> {
  const { client, plan, timing, changes } = opts
  const swarm = swarmAgentFromGrpc(client)
  const byComposeName = new Map(plan.services.map((s) => [s.composeName, s]))
  const jobs = jobNames(plan)

  for (const service of plan.services) {
    for (const name of service.dependsOn) {
      const dependency = byComposeName.get(name)!
      await naming(name, () =>
        waitForSwarmServiceCondition(swarm, {
          serviceName: dependency.name,
          condition: service.dependsOnConditions?.[name] ?? "service_started",
          replicas: dependency.replicas,
          restartPolicy: dependency.restartPolicy,
          currentSpecOnly: true,
          onPoll: fenceDeploySideEffect,
          ...(timing.pollMs !== undefined ? { pollMs: timing.pollMs } : {}),
          ...(timing.timeoutMs !== undefined ? { timeoutMs: timing.timeoutMs } : {}),
        })
      )
    }
    await fenceDeploySideEffect()
    const change = await applyService(
      client,
      service,
      serviceSpec(service, opts.limits, jobs.has(service.composeName)),
      opts.known.has(service.name)
    )
    changes.push(change)
    opts.onLog(
      `[deploy] compose service ${service.composeName} ${change.updated ? "updated" : "created"}`
    )
  }

  for (const [index, service] of plan.services.entries()) {
    // Another service depends on each job, so its success was awaited above.
    if (jobs.has(service.composeName)) continue
    const { updated } = changes[index]!
    await naming(service.composeName, async () => {
      await waitForServiceHealthy({
        agent: client,
        serviceName: service.name,
        replicas: service.replicas,
        channel: opts.channel,
        hasHealthcheck: hasHealthcheck(service),
        expectUpdate: updated,
        // The repair kills the container, which is unsafe for a database.
        repairBinding: !hasWritableMount(service) && service.restartPolicy !== "on-failure",
        timeoutMs: timing.timeoutMs ?? rolloutTimeoutMs(service),
        ...(timing.pollMs !== undefined ? { pollMs: timing.pollMs } : {}),
      })
      // An update already went through Swarm's own monitoring window.
      if (!updated && !hasHealthcheck(service)) {
        await waitUntilStaysUp(client, service, timing)
      }
    })
    opts.onLog(`[deploy] compose service ${service.composeName} is up`)
  }
}

/** Returns the services it created and could not remove. */
async function undoChanges(
  client: Client,
  appId: string,
  changes: Change[]
): Promise<string[]> {
  const kept: string[] = []
  for (const { name, updated } of [...changes].reverse()) {
    try {
      if (updated) {
        await grpcUnary<ServiceRollbackResponse>(
          client.serviceRollback.bind(client),
          { serviceName: name }
        )
      } else {
        await swarmAgentFromGrpc(client).serviceRemove({ serviceName: name })
      }
    } catch (error) {
      workerLog.error({ appId, name, updated, error }, "compose: undo failed")
      if (!updated) kept.push(name)
    }
  }
  return kept
}

/** Host paths each service writes to, by Swarm service name. */
function writtenPaths(plan: PlannedComposeStack): Map<string, Set<string>> {
  return new Map(
    plan.services.map((service) => [
      service.name,
      new Set(
        service.mounts
          .filter((mount) => !mount.readOnly)
          .map((mount) => mount.hostPath)
      ),
    ])
  )
}

/**
 * Refuse a file that hands a writable volume to another service. Services
 * change one after the other and removed ones go last, so both would write to
 * the same files.
 */
async function assertVolumesStay(opts: {
  db: Db
  app: typeof apps.$inferSelect
  kindToken: string
  plan: PlannedComposeStack
  previous: ReadonlySet<string>
  stale: string[]
}): Promise<void> {
  const { app, plan, previous, stale } = opts
  if (previous.size === 0) return
  const [online] = app.current_build_id
    ? await opts.db
        .select({ release: builds.release })
        .from(builds)
        .where(eq(builds.id, app.current_build_id))
        .limit(1)
    : []
  const sealed = online?.release?.composeSource
  const before = sealed
    ? writtenPaths(
        planComposeSwarmDeploy({
          compose: await openComposeSource(sealed),
          kindToken: opts.kindToken,
          network: "online",
          labels: {},
        })
      )
    : null
  const after = writtenPaths(plan)
  // Without a record of its file, a removed service may own any volume, even
  // one that the new file gives to a service that stays.
  const unknownWriter = stale.some((name) => !before?.has(name))
  const takesOver = (name: string, path: string) => {
    if (before?.get(name)?.has(path)) return false
    return (
      unknownWriter ||
      [...(before ?? [])].some(
        ([other, paths]) =>
          other !== name && paths.has(path) && !after.get(other)?.has(path)
      )
    )
  }
  const conflict = plan.services.find((service) =>
    [...after.get(service.name)!].some((path) => takesOver(service.name, path))
  )
  if (conflict) {
    throw new Error(
      `Compose service "${conflict.composeName}" takes over a volume that another service may still be writing to. Stop the app, then deploy again: its files are kept.`
    )
  }
}

/** Runs under the app deploy lease held by the caller. */
export async function applyComposeRelease(opts: {
  db: Db
  appId: string
  composeSource: string
  /** Images pinned by digest, by Compose service name. */
  images?: Record<string, string> | undefined
  onLog: (line: string) => void
  /** Called with the entrypoint port once the file is valid, before any change. */
  beforeApply?: (port: number | null) => Promise<void>
  /** Shorter waits for tests. */
  timing?: Timing
}): Promise<ComposeReleaseResult> {
  const { db, appId, onLog } = opts
  const [row] = await db
    .select({ app: apps, owner_id: projects.owner_id })
    .from(apps)
    .innerJoin(projects, eq(apps.project_id, projects.id))
    .where(eq(apps.id, appId))
    .limit(1)
  if (!row) throw new Error(`App not found: ${appId}`)
  const { app } = row

  const env: Record<string, string> = {}
  // The lease is held by the build that this puts online.
  const buildId = currentDeployLease()?.buildId
  if (buildId) {
    const [build] = await db
      .select({ commit_sha: builds.commit_sha })
      .from(builds)
      .where(eq(builds.id, buildId))
      .limit(1)
    Object.assign(env, platformEnv(appId, buildId, build?.commit_sha ?? null))
  }
  Object.assign(env, await buildEnvForDeploy(db, appId, "prod", "runtime"))

  // Swarm names and volume paths derive from this token: never change it.
  const kindToken = `${app.slug}-${app.id}`.replace(/[^a-z0-9-]+/gi, "-")
  // An overlay network needs an active Swarm.
  await fenceDeploySideEffect()
  const swarmClient = createAgentClient()
  try {
    await swarmAgentFromGrpc(swarmClient).swarmEnsureSingleNode({})
  } finally {
    swarmClient.close()
  }
  const network = await ensureProjectSwarmNetwork(db, app.project_id)
  const plan = planComposeSwarmDeploy({
    compose: opts.composeSource,
    kindToken,
    network,
    extraEnv: env,
    replicas: app.replicas ?? 1,
    labels: {
      "ploydok.kind": "app",
      "ploydok.app_id": appId,
      "ploydok.owner_id": row.owner_id,
    },
  })
  for (const service of plan.services) {
    service.image = opts.images?.[service.composeName] ?? service.image
  }
  const names = plan.services.map((service) => service.name)
  // Names are shortened. Updating a service that exists would otherwise let the
  // second of two similar names replace the first.
  const duplicate = plan.services.find((s, i) => names.indexOf(s.name) !== i)
  if (duplicate) {
    throw new Error(
      `Compose service "${duplicate.composeName}" shares its first 20 characters with another service. Rename one of them.`
    )
  }
  const runtimeRef = plan.entrypoint?.name ?? names[0]
  if (!runtimeRef) throw new Error("The Compose file declares no service")
  const previous = new Set(
    [app.swarm_service_name, ...(app.swarm_service_names ?? [])].filter(
      (name): name is string => Boolean(name)
    )
  )
  const stale = [...previous].filter((name) => !names.includes(name))
  const entrypointService = plan.services.find((s) => s.name === plan.entrypoint?.name)

  const client = createAgentClient()
  const changes: Change[] = []
  let restoreRoute: (() => Promise<void>) | null = null
  const recordedNames = app.swarm_service_names ?? []
  const setServiceNames = async (serviceNames: string[]) => {
    const updated = await db
      .update(apps)
      .set({ swarm_service_names: serviceNames.length ? serviceNames : null })
      .where(and(eq(apps.id, appId), currentDeployLeaseCondition()))
      .returning({ id: apps.id })
    if (!updated[0]) {
      throw new DeployLeaseLostError("lease changed before Compose services changed")
    }
  }
  const saveNames = async (serviceNames: string[]) => {
    const updated = await db
      .update(apps)
      .set({
        runtime_mode: "swarm",
        ...(buildId ? { current_build_id: buildId } : {}),
        swarm_service_name: runtimeRef,
        swarm_service_names: serviceNames,
        container_id: null,
        status: "running",
        runtime_port: plan.entrypoint?.port ?? app.runtime_port,
        runtime_has_healthcheck: Boolean(
          entrypointService && hasHealthcheck(entrypointService)
        ),
        updated_at: new Date(),
      })
      .where(and(eq(apps.id, appId), currentDeployLeaseCondition()))
      .returning({ id: apps.id })
    if (!updated[0]) {
      throw new DeployLeaseLostError("lease changed before Compose runtime commit")
    }
  }

  try {
    await assertVolumesStay({ db, app, kindToken, plan, previous, stale })
    await opts.beforeApply?.(plan.entrypoint?.port ?? null)
    // Named before they exist: a service whose task has no container yet can
    // only be found, and removed with the app, by its name.
    await setServiceNames([...new Set([...previous, ...names])])
    try {
      await applyStack({
        client,
        plan,
        known: previous,
        limits: resolveResourceLimits(app),
        channel: `runtime:${appId}`,
        onLog,
        timing: opts.timing ?? {},
        changes,
      })
      if (plan.entrypoint) {
        // The overlay exists locally only once a task has joined it.
        await fenceDeploySideEffect()
        await ensureCaddyOnProjectNetwork(getSharedAgent(), network)
        if (app.domain) {
          const caddy = new CaddyClient()
          restoreRoute = await captureAppRoute(db, caddy, appId, previous.size > 0)
          await publishRoute(db, caddy, app, plan.entrypoint, buildId, onLog)
        }
      }
      await fenceDeploySideEffect()
      // Keep the services to remove on the row until they are really gone.
      await saveNames([...names, ...stale])
    } catch (error) {
      await runOwnedDeployReconciliation(async () => {
        await restoreRoute?.().catch((routeError) =>
          workerLog.error({ appId, routeError }, "compose: route not restored")
        )
        const kept = await undoChanges(client, appId, changes)
        await setServiceNames([...recordedNames, ...kept])
      }).catch((cleanupError) =>
        workerLog.error({ appId, cleanupError }, "compose: undo failed")
      )
      throw error
    }

    // The new stack is live from here: a cancellation or a failed removal must
    // not report the release as failed.
    if (stale.length > 0) {
      await runOwnedDeployReconciliation(async () => {
        const kept: string[] = []
        for (const name of stale) {
          try {
            await swarmAgentFromGrpc(client).serviceRemove({ serviceName: name })
          } catch (error) {
            kept.push(name)
            workerLog.warn({ appId, name, error }, "compose: old service not removed")
            onLog(`[deploy] old service ${name} could not be removed, the next deploy retries`)
          }
        }
        await saveNames([...names, ...kept])
      }).catch((error) =>
        workerLog.warn({ appId, stale, error }, "compose: old services cleanup failed")
      )
    }
  } finally {
    client.close()
  }

  onLog(`[deploy] compose stack live: ${names.join(", ")}`)
  return { serviceNames: names, entrypoint: plan.entrypoint, runtimeRef }
}

async function publishRoute(
  db: Db,
  caddy: CaddyClient,
  app: typeof apps.$inferSelect,
  entrypoint: { name: string; port: number },
  buildId: string | undefined,
  onLog: (line: string) => void
): Promise<void> {
  const upstream = { host: entrypoint.name, port: entrypoint.port }
  const { routeApplied } = await publishHealthyAppRoute({
    db,
    appId: app.id,
    ...(buildId ? { buildId } : {}),
    hostname: app.domain!,
    getCurrentRouteHost: () => caddy.getRouteHost(app.id),
    proxied: app.cdn_mode === "external",
    beforePersist: fenceDeploySideEffect,
    applyRoute: async () => {
      await fenceDeploySideEffect()
      await caddy.setUpstream(
        app.id,
        app.domain!,
        upstream,
        await appRouteMiddlewares(db, app.id)
      )
    },
    afterRoute: async () => {
      const aliases = await syncAppDomainAliases({
        db,
        appId: app.id,
        caddy,
        upstream,
        beforeSideEffect: fenceDeploySideEffect,
      })
      if (aliases.errors.length) throw new Error("Alias routing requires attention")
    },
  })
  if (routeApplied) {
    await fenceDeploySideEffect()
    await purgeAppCaches(db, app.id, caddy)
  }
  onLog(
    routeApplied
      ? `[deploy] Caddy upstream ${entrypoint.name}:${entrypoint.port}`
      : "[deploy] compose stack is healthy but its primary route requires DNS/TLS action"
  )
}
