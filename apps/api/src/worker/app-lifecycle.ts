// SPDX-License-Identifier: AGPL-3.0-only
//
// Restart, rollback, scale and stop. Each one applies a recorded release under
// the app deploy lease, so it never runs next to a deployment and never picks
// up a setting saved for the next one.
import { and, desc, eq, gt, inArray, sql } from "drizzle-orm"
import { app_deploy_leases, apps, builds, projects } from "@ploydok/db"
import type { Db } from "@ploydok/db"
import { getRegistryCredential } from "@ploydok/db/queries"
import { appRouteMiddlewares } from "../caddy/app-middlewares.js"
import { purgeAppCaches } from "../caddy/purge.js"
import { getSharedCaddy } from "../debug/singletons.js"
import { classifyAppDomainWithInstanceBase } from "../domains/app-domain.js"
import {
  assertDomainAvailable,
  DomainCollisionError,
} from "../domains/availability.js"
import { publishHealthyAppRoute, syncAppDomainAliases } from "../domains/routing.js"
import { decryptField } from "../github/app-credentials.js"
import { openComposeSource, platformEnv } from "../services/release.js"
import { imageRepoForApp } from "../services/runtime-containers.js"
import {
  createRunningBuildLookup,
  recordCurrentBuild,
  type RuntimeIdentity,
} from "../services/runtime-build.js"
import {
  currentDeployLease,
  currentDeployLeaseCondition,
  DeployLeaseLostError,
  fenceDeploySideEffect,
  runOwnedDeployReconciliation,
  withRoutingDeployLease,
} from "./app-deploy-lock.js"
import { applyComposeRelease } from "./compose-deploy.js"
import {
  caddyStaticRootForApp,
  currentStaticRelease,
  promoteStaticRelease,
} from "./handlers/build-static.js"
import { logBus } from "./log-bus.js"
import { workerLog } from "./logger.js"
import {
  loadRuntimeEnv,
  runSwarmDeploy,
  scaleSwarmApp,
  stopSwarmApp,
} from "./swarm-runner.js"

const SUCCESSFUL: Array<"succeeded" | "succeeded_with_warning"> = [
  "succeeded",
  "succeeded_with_warning",
]

/** A refusal the caller can act on, with the HTTP status that describes it. */
export class LifecycleError extends Error {
  constructor(
    readonly status: 404 | 409,
    readonly code: string,
    message: string
  ) {
    super(message)
    this.name = "LifecycleError"
  }
}

export interface LifecycleOptions {
  /** Called once every check passed and the runtime is about to change. */
  onStart?: () => void
}

type AppRow = typeof apps.$inferSelect & { owner_id: string }
type ReleaseBuild = Pick<
  typeof builds.$inferSelect,
  | "id"
  | "status"
  | "build_method"
  | "image_tag"
  | "release"
  | "commit_sha"
  | "runtime_ref"
  | "routing_domain"
>
type ReleaseKind = "image" | "compose" | "static"

const releaseColumns = {
  id: builds.id,
  status: builds.status,
  build_method: builds.build_method,
  image_tag: builds.image_tag,
  release: builds.release,
  commit_sha: builds.commit_sha,
  runtime_ref: builds.runtime_ref,
  routing_domain: builds.routing_domain,
}

function releaseKind(
  build: Pick<ReleaseBuild, "release"> & { build_method: string | null }
): ReleaseKind {
  if (build.release?.staticRelease || build.build_method === "static") {
    return "static"
  }
  if (build.release?.composeSource || build.build_method === "compose") {
    return "compose"
  }
  return "image"
}

/** Static directories were named after the commit before releases existed. */
function staticReleaseName(build: ReleaseBuild): string | null {
  return build.release?.staticRelease ?? build.commit_sha
}

async function loadApp(db: Db, appId: string): Promise<AppRow> {
  const [row] = await db
    .select({ app: apps, owner_id: projects.owner_id })
    .from(apps)
    .innerJoin(projects, eq(apps.project_id, projects.id))
    .where(eq(apps.id, appId))
    .limit(1)
  if (!row) throw new LifecycleError(404, "NOT_FOUND", "App not found")
  return { ...row.app, owner_id: row.owner_id }
}

function successfulBuilds(db: Db, appId: string) {
  return db
    .select(releaseColumns)
    .from(builds)
    .where(and(eq(builds.app_id, appId), inArray(builds.status, SUCCESSFUL)))
    .orderBy(desc(builds.created_at), desc(builds.id))
}

/**
 * Build that is online, or that was online last when nothing runs. Null when
 * the app never went online.
 */
async function currentBuild(
  db: Db,
  app: RuntimeIdentity,
  runningBuild = createRunningBuildLookup(db)
): Promise<{ current: ReleaseBuild; history: ReleaseBuild[] } | null> {
  const history = await successfulBuilds(db, app.id)
  const live = await runningBuild(app)
  if (live) {
    // Read by id: a build cancelled during its last hook is online without
    // being a success.
    const [current] = await db
      .select(releaseColumns)
      .from(builds)
      .where(eq(builds.id, live.id))
      .limit(1)
    if (current) return { current, history }
  }
  // Nothing recorded, and a crashed app has no task to infer the build from.
  const current =
    history.find(
      (build) =>
        build.runtime_ref !== null && build.runtime_ref === app.swarm_service_name
    ) ?? history[0]
  return current ? { current, history } : null
}

async function recordRelease(
  db: Db,
  appId: string,
  buildId: string,
  runtimeRef: string
): Promise<void> {
  await fenceDeploySideEffect()
  await db
    .update(builds)
    .set({ runtime_ref: runtimeRef })
    .where(
      and(
        eq(builds.app_id, appId),
        eq(builds.id, buildId),
        currentDeployLeaseCondition()
      )
    )
  await recordCurrentBuild(db, appId, buildId)
}

async function registryAuth(db: Db, app: AppRow) {
  if (app.git_provider !== "image" || !app.registry_credential_id) return {}
  const row = await getRegistryCredential(
    db,
    app.owner_id,
    app.registry_credential_id
  )
  if (!row) return {}
  const password = await decryptField(
    row.password_enc as Buffer,
    row.password_nonce as Buffer
  )
  return { registryAuth: { username: row.username, password } }
}

const busy = () =>
  new LifecycleError(
    409,
    "APP_BUSY",
    "A deployment or another operation is in progress for this app"
  )

type SelectBuild = (
  app: AppRow,
  current: ReleaseBuild,
  history: ReleaseBuild[]
) => ReleaseBuild

/**
 * Run `task` under the app lease, held by the build that `select` returns: the
 * one the operation puts or keeps online. A refusal thrown by `select` reaches
 * the caller before anything changed.
 */
async function withAppLease<T>(
  db: Db,
  appId: string,
  select: SelectBuild,
  task: (app: AppRow, build: ReleaseBuild) => Promise<T>
): Promise<T> {
  const resolve = async () => {
    const app = await loadApp(db, appId)
    const found = await currentBuild(db, app)
    if (!found) {
      throw new LifecycleError(
        409,
        "NO_SUCCESSFUL_BUILD",
        "This app has no successful deployment yet"
      )
    }
    return { app, build: select(app, found.current, found.history) }
  }
  const { build } = await resolve()
  let entered = false
  const result = await withRoutingDeployLease(db, appId, build.id, async () => {
    entered = true
    // The app may have changed while the lease was being taken.
    const locked = await resolve()
    if (locked.build.id !== build.id) throw busy()
    return { value: await task(locked.app, locked.build) }
  })
  if (result) return result.value
  if (!entered) throw busy()
  throw new DeployLeaseLostError(
    "The operation lost its deploy lease before it finished"
  )
}

const keepCurrent: SelectBuild = (_app, current) => current

async function applyImageRelease(
  db: Db,
  app: AppRow,
  build: ReleaseBuild,
  hostname = app.domain
): Promise<void> {
  const deployed = await runSwarmDeploy({
    appId: app.id,
    imageRef: build.image_tag!,
    env: {
      ...(app.git_provider === "image"
        ? {}
        : platformEnv(app.id, build.id, build.commit_sha)),
      ...(await loadRuntimeEnv(db, app.id)),
    },
    db,
    release: build.release,
    requireImage: true,
    ...(hostname && hostname !== app.domain ? { hostname } : {}),
    ...(await registryAuth(db, app)),
  })
  await recordRelease(db, app.id, build.id, deployed.runtimeRef)
}

async function applyComposeBuild(
  db: Db,
  app: AppRow,
  build: ReleaseBuild
): Promise<void> {
  const applied = await applyComposeRelease({
    db,
    appId: app.id,
    composeSource: await openComposeSource(build.release!.composeSource!),
    images: build.release!.composeImages,
    onLog: (line) => logBus.publish(`runtime:${app.id}`, line),
  })
  await recordRelease(db, app.id, build.id, applied.runtimeRef)
}

async function applyStaticRelease(
  db: Db,
  app: AppRow,
  build: ReleaseBuild,
  hostname: string | null
): Promise<void> {
  const previous = await currentStaticRelease(app.id)
  await fenceDeploySideEffect()
  await promoteStaticRelease(app.id, staticReleaseName(build)!)
  try {
    if (hostname) {
      const caddy = getSharedCaddy()
      const files = {
        root: caddyStaticRootForApp(app.id),
        spaFallback: app.static_spa_fallback,
      }
      const route = await publishHealthyAppRoute({
        db,
        appId: app.id,
        buildId: build.id,
        hostname,
        getCurrentRouteHost: () => caddy.getRouteHost(app.id),
        proxied: app.cdn_mode === "external",
        beforePersist: fenceDeploySideEffect,
        applyRoute: async () => {
          await fenceDeploySideEffect()
          await caddy.upsertStaticRoute({
            appId: app.id,
            host: hostname,
            ...files,
            middlewares: await appRouteMiddlewares(db, app.id),
          })
        },
        afterRoute: async () => {
          const aliases = await syncAppDomainAliases({
            db,
            appId: app.id,
            caddy,
            static: files,
            beforeSideEffect: fenceDeploySideEffect,
          })
          if (aliases.errors.length) {
            throw new Error("Alias routing requires attention")
          }
        },
      })
      if (route.routeApplied) {
        await fenceDeploySideEffect()
        await purgeAppCaches(db, app.id, caddy)
      }
    }
    await fenceDeploySideEffect()
    const updated = await db
      .update(apps)
      .set({
        status: "serving",
        container_id: null,
        ...(hostname && hostname !== app.domain
          ? {
              domain: hostname,
              domain_source: classifyAppDomainWithInstanceBase(hostname),
            }
          : {}),
        updated_at: new Date(),
      })
      .where(and(eq(apps.id, app.id), currentDeployLeaseCondition()))
      .returning({ id: apps.id })
    if (!updated[0]) throw new DeployLeaseLostError()
    await recordCurrentBuild(db, app.id, build.id)
  } catch (error) {
    // A successor that took the lease may already have published its own files.
    if (previous) {
      await runOwnedDeployReconciliation(() =>
        promoteStaticRelease(app.id, previous)
      ).catch((restoreError) =>
        workerLog.error(
          { appId: app.id, err: restoreError },
          "static rollback: previous release could not be restored"
        )
      )
    }
    throw error
  }
}

/** Refuse a build that cannot be applied before anything changes. */
function assertApplicable(build: ReleaseBuild): void {
  const kind = releaseKind(build)
  const missing =
    kind === "image"
      ? !build.image_tag
      : kind === "compose"
        ? !build.release?.composeSource
        : !staticReleaseName(build)
  if (missing) {
    throw new LifecycleError(
      409,
      "RELEASE_NOT_RECORDED",
      "This deployment does not record what it put online. Deploy the app again."
    )
  }
}

/** Built by Ploydok for this app, whatever the source of the app is today. */
function ownedTag(appId: string, tag: string): boolean {
  return `/${tag}`.includes(`/${imageRepoForApp(appId)}:`)
}

/**
 * A tag that is not pinned designates the last image pushed under it. Refuse a
 * tag that Ploydok does not own, and one that a later build of the app reused,
 * even a failed one: this build's own image can no longer be told.
 */
async function assertImageKept(
  db: Db,
  app: AppRow,
  target: ReleaseBuild
): Promise<void> {
  const kind = releaseKind(target)
  const tag = target.image_tag ?? ""
  let lost =
    kind === "compose"
      ? Object.values(target.release?.composeImages ?? {}).some(
          (image) => !image.includes("@")
        )
      : kind === "image" && !tag.includes("@") && !ownedTag(app.id, tag)
  if (!lost && kind === "image" && !tag.includes("@")) {
    const [reused] = await db
      .select({ reused_by: builds.id })
      .from(builds)
      .where(
        and(
          eq(builds.app_id, app.id),
          eq(builds.image_tag, tag),
          sql`${builds.created_at} > (
            SELECT target.created_at FROM builds target WHERE target.id = ${target.id}
          )`
        )
      )
      .limit(1)
    lost = Boolean(reused)
  }
  if (lost) {
    throw new LifecycleError(
      409,
      "RELEASE_NOT_RECORDED",
      "The exact image of this version is not known any more. Deploy that version again instead."
    )
  }
}

/**
 * Re-apply the release that is online, with the environment values of now. The
 * route stays in place and Swarm starts the new task before stopping the old
 * one. A stopped app is created again from the build it ran last.
 */
export async function restartRelease(
  db: Db,
  appId: string,
  opts: LifecycleOptions = {}
): Promise<void> {
  const select: SelectBuild = (_app, build) => {
    if (releaseKind(build) === "static") {
      throw new LifecycleError(
        409,
        "RESTART_NOT_APPLICABLE",
        "A static site has no process to restart. Deploy it again instead."
      )
    }
    assertApplicable(build)
    return build
  }
  await withAppLease(db, appId, select, async (app, build) => {
    await fenceDeploySideEffect()
    await db
      .update(apps)
      .set({ status: "restarting", updated_at: new Date() })
      .where(and(eq(apps.id, appId), currentDeployLeaseCondition()))
    opts.onStart?.()
    try {
      if (releaseKind(build) === "compose") {
        await applyComposeBuild(db, app, build)
      } else {
        await applyImageRelease(db, app, build)
      }
    } catch (error) {
      await restoreStatus(db, app).catch((statusError) =>
        workerLog.error(
          { appId, err: statusError },
          "restart: previous status could not be restored"
        )
      )
      throw error
    }
  })
}

/**
 * Leave "restarting" even when the lease was lost, unless another operation
 * took over: that one now owns the status.
 */
async function restoreStatus(db: Db, app: AppRow): Promise<void> {
  const token = currentDeployLease()?.token ?? ""
  await db
    .update(apps)
    .set({
      status: app.status === "restarting" ? "running" : app.status,
      updated_at: new Date(),
    })
    .where(
      and(
        eq(apps.id, app.id),
        eq(apps.status, "restarting"),
        sql`NOT EXISTS (
          SELECT 1 FROM app_deploy_leases lease
          WHERE lease.app_id = ${app.id}
            AND lease.lease_token <> ${token}
            AND lease.lease_until > now()
        )`
      )
    )
}

function defaultRollbackTarget(
  current: ReleaseBuild,
  history: ReleaseBuild[]
): ReleaseBuild | undefined {
  const kind = releaseKind(current)
  return history.find((build) => {
    if (build.id === current.id || releaseKind(build) !== kind) return false
    if (kind === "image") {
      return build.image_tag !== null && build.image_tag !== current.image_tag
    }
    if (kind === "static") {
      return staticReleaseName(build) !== staticReleaseName(current)
    }
    return Boolean(build.release?.composeSource)
  })
}

/** Images a rollback without a chosen build needs. Retention must keep them. */
export async function rollbackImages(
  db: Db,
  app: RuntimeIdentity,
  runningBuild?: ReturnType<typeof createRunningBuildLookup>
): Promise<string[]> {
  const found = await currentBuild(db, app, runningBuild)
  const target = found && defaultRollbackTarget(found.current, found.history)
  if (!target) return []
  return [
    ...(target.image_tag ? [target.image_tag] : []),
    ...Object.values(target.release?.composeImages ?? {}),
  ]
}

/**
 * Put a past build back online with the settings it was released with and the
 * environment values of now. Without `buildId`, picks the newest successful
 * build that is not the running one. Fails, and keeps the current version, when
 * that exact build cannot be applied.
 */
export async function rollbackToBuild(
  db: Db,
  appId: string,
  buildId?: string,
  opts: LifecycleOptions = {}
): Promise<void> {
  const select: SelectBuild = (app, current, history) => {
    const target = buildId
      ? history.find((build) => build.id === buildId)
      : defaultRollbackTarget(current, history)
    if (!target) {
      throw buildId
        ? new LifecycleError(
            409,
            "INVALID_BUILD_STATUS",
            "The rollback target is not a successful build of this app"
          )
        : new LifecycleError(
            409,
            "NO_ROLLBACK_TARGET",
            "There is no earlier successful version to roll back to"
          )
    }
    assertApplicable(target)
    const online = Boolean(
      app.swarm_service_name || app.container_id || app.status === "serving"
    )
    if (online && releaseKind(target) !== releaseKind(current)) {
      throw new LifecycleError(
        409,
        "ROLLBACK_KIND_CHANGED",
        "That version was deployed with another build method. Deploy it again instead."
      )
    }
    return target
  }
  await withAppLease(db, appId, select, async (app, target) => {
    await assertImageKept(db, app, target)
    const kind = releaseKind(target)
    const hostname = target.routing_domain ?? app.domain
    if (hostname && hostname !== app.domain && kind !== "compose") {
      try {
        await assertDomainAvailable(db, hostname, { excludeAppId: appId })
      } catch (error) {
        if (!(error instanceof DomainCollisionError)) throw error
        throw new LifecycleError(409, error.code, error.message)
      }
    }
    opts.onStart?.()
    if (kind === "static") {
      await applyStaticRelease(db, app, target, hostname)
    } else if (kind === "compose") {
      await applyComposeBuild(db, app, target)
    } else {
      await applyImageRelease(db, app, target, hostname)
    }
  })
}

export async function scaleRelease(
  db: Db,
  appId: string,
  replicas: number
): Promise<void> {
  await withAppLease(db, appId, keepCurrent, () =>
    scaleSwarmApp(appId, replicas, db)
  )
}

/** Take the app offline. An app that never deployed has no build to lease. */
export async function stopRelease(
  db: Db,
  appId: string,
  opts: LifecycleOptions = {}
): Promise<void> {
  const stop = async () => {
    opts.onStart?.()
    await stopSwarmApp(appId, db)
  }
  const app = await loadApp(db, appId)
  // Stopping replaces the status that keeps deployments out of a deletion.
  if (app.status === "deleting") throw busy()
  if (await currentBuild(db, app)) {
    await withAppLease(db, appId, keepCurrent, stop)
    return
  }
  const [lease] = await db
    .select({ app_id: app_deploy_leases.app_id })
    .from(app_deploy_leases)
    .where(
      and(
        eq(app_deploy_leases.app_id, appId),
        gt(app_deploy_leases.lease_until, new Date())
      )
    )
    .limit(1)
  if (lease) throw busy()
  await stop()
}

/**
 * An API that died during a restart leaves "restarting" behind, and nothing
 * else writes that status. Returns how many apps are still leased, so the
 * caller can come back once those leases expired or were released.
 */
export async function settleInterruptedRestarts(db: Db): Promise<number> {
  const leased = sql`EXISTS (
    SELECT 1 FROM app_deploy_leases lease
    WHERE lease.app_id = ${apps.id} AND lease.lease_until > now()
  )`
  await db
    .update(apps)
    .set({ status: "running", updated_at: new Date() })
    .where(and(eq(apps.status, "restarting"), sql`NOT ${leased}`))
  const remaining = await db
    .select({ id: apps.id })
    .from(apps)
    .where(eq(apps.status, "restarting"))
  return remaining.length
}
