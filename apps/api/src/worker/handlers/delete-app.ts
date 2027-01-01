// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Delete-app cascade handler: Coolify-style.
 *
 * Steps performed:
 *  1. Cancel a running deployment and keep new ones out, tear the previews
 *     down, then stop the Swarm services and leftover containers. Nothing is
 *     erased unless they are confirmed gone: the job fails and the app stays,
 *     so the owner can delete it again.
 * The next steps are best-effort, all errors collected and surfaced:
 *  2. Delete app registry manifests and local images. Scheduled GC reclaims blobs.
 *  3. Remove the Caddy routes of the app, aliases included.
 *  4. Delete on-disk build workspaces (~/.ploydok-dev/builds/<appId>/), then
 *     volumes and static files, unless the workloads were left running. The
 *     app stays when its volumes could not be erased, so a retry finishes.
 *  5. Delete the `apps` row: `builds`, `domains`, `env_vars` cascade via FK.
 *  6. Remove the project networks when this was their last consumer.
 *
 * Triggered by job `app.delete.requested`. Each option flag mirrors the
 * Coolify API (`delete_volumes`, `docker_cleanup`, `delete_configurations`,
 * `delete_connected_networks`).
 */
import path from "node:path"
import { rm } from "node:fs/promises"
import { and, eq, inArray, ne } from "drizzle-orm"
import { z } from "zod"
import { app_delete_jobs, apps, builds, preview_deployments, projects } from "@ploydok/db"
import type { Db } from "@ploydok/db"
import { claimAppForDeletion } from "../app-deploy-lock"
import { claimQueuedRow } from "../queue-claim"
import { auditUnauthorized, auditClaimed } from "../queue-audit"
import { env } from "../../env"
import { workerLog as logger } from "../logger"
import { CaddyClient } from "../../caddy/client.js"
import { removeAppRoutes } from "../../domains/routing.js"
import { removeAppFromCloudflare } from "../../cloudflare/cleanup.js"
import { projectHasRemainingNetworkConsumers, removeProjectNetworks } from "../../caddy/attachment.js"
import { getSharedAgent, getSharedCaddy } from "../../debug/singletons.js"
import { createAgentClient } from "../../agent/client.js"
import { isNotFound, toAgentError } from "../../agent/errors.js"
import { staticRootForApp } from "./build-static.js"
import { previewResourceId } from "./preview-deploy.js"
import { handlePreviewTeardown } from "./preview-teardown.js"
import { removeComposeSwarmServices, swarmAgentFromGrpc } from "../compose-swarm.js"
import { deleteRepository } from "../registry.js"
import { imageRepoForApp } from "../../services/runtime-containers.js"
import { purgeAppVolumeRoot } from "../../services/app-volumes.js"

export interface DeleteAppOptions {
  appId: string
  /** Wipe app registry manifests and local images. Default true. */
  deleteImages?: boolean
  /** Stop and remove the workloads. False leaves them running, with the
   * images, volumes and static files they use. Default true. */
  dockerCleanup?: boolean
  /** Remove the on-disk build workspace. Default true. */
  deleteBuildArtifacts?: boolean
  /** Remove the Caddy upstream + route. Default true. */
  deleteCaddyRoutes?: boolean
  /** Override Caddy admin URL (tests). */
  caddyBaseUrl?: string
  /** Override agent socket path (tests). */
  agentSocketPath?: string
}

export interface DeleteAppResult {
  appId: string
  steps: {
    containers: { ok: boolean; error?: string }
    registry: { ok: boolean; tagsDeleted: number; kept?: true; error?: string }
    localImages: { ok: boolean; kept?: true; error?: string }
    caddy: { ok: boolean; error?: string }
    buildArtifacts: { ok: boolean; error?: string }
    staticArtifacts: { ok: boolean; kept?: true; error?: string }
    appVolumes: { ok: boolean; kept?: true; error?: string }
    cloudflare?: { ok: boolean; error?: string }
    dbCascade: { ok: boolean; error?: string }
  }
}

const DeleteAppPayloadSchema = z.object({
  jobId: z.string().optional(),
  appId: z.string().optional(),
})

const log = logger.child({ handler: "delete-app" })

function errToString(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

// Docker refuses to delete an image while a container still references it.
// Swarm tasks and retained blue/green containers disappear shortly after the
// stop step, so a bounded retry absorbs that window instead of leaving an
// orphan image behind.
const IMAGE_IN_USE = /being used by|must be forced|status code 409/i
const IMAGE_REMOVE_ATTEMPTS = 5
const IMAGE_REMOVE_RETRY_MS = Number(Bun.env["PLOYDOK_IMAGE_REMOVE_RETRY_MS"] ?? 2_000)

async function removeImageWithRetry(image: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await getSharedAgent().imageRemove({ image, allTags: true })
      return
    } catch (err) {
      if (attempt >= IMAGE_REMOVE_ATTEMPTS || !IMAGE_IN_USE.test(errToString(err))) throw err
      log.info({ image, attempt }, "image still in use, retrying removal")
      await new Promise((resolve) => setTimeout(resolve, IMAGE_REMOVE_RETRY_MS))
    }
  }
}

export function failedDeleteSteps(result: DeleteAppResult): string[] {
  return Object.entries(result.steps)
    .filter(([, step]) => !step.ok)
    .map(([name]) => name)
}

function stepNotes(result: DeleteAppResult): string {
  return Object.entries(result.steps)
    .flatMap(([name, step]) => {
      if (step.error) return [`[${name}] ${step.error}`]
      return "kept" in step ? [`[${name}] kept: the workloads were left running`] : []
    })
    .join("; ")
}

/** Erase the app's persistent files. Irreversible, so it runs last. */
export async function purgeAppStorage(app: {
  id: string
  slug: string
}): Promise<Pick<DeleteAppResult["steps"], "staticArtifacts" | "appVolumes">> {
  const steps: Pick<
    DeleteAppResult["steps"],
    "staticArtifacts" | "appVolumes"
  > = { staticArtifacts: { ok: true }, appVolumes: { ok: true } }
  try {
    await rm(path.dirname(staticRootForApp(app.id)), {
      recursive: true,
      force: true,
    })
  } catch (err) {
    steps.staticArtifacts = { ok: false, error: errToString(err) }
    log.warn({ appId: app.id, err }, "static artifacts cleanup failed (continuing)")
  }

  try {
    await purgeAppVolumeRoot(app)
  } catch (err) {
    steps.appVolumes = { ok: false, error: errToString(err) }
    log.error({ appId: app.id, err }, "app volumes could not be erased")
  }
  return steps
}

// Docker's answer when Swarm was never enabled: no service can exist.
const SWARM_INACTIVE = /docker swarm init/i

/** Remove what no app row recorded, then check that Docker runs nothing left.
 * Swarm drains tasks after acknowledging removal. Checked once blue/green
 * containers are gone too, since they carry the same app label. */
async function assertWorkloadsGone(db: Db, appId: string): Promise<void> {
  const { runtimeServiceName, waitForAppContainersGone } = await import("../swarm-runner.js")
  const [app] = await db
    .select({ id: apps.id, slug: apps.slug })
    .from(apps)
    .where(eq(apps.id, appId))
    .limit(1)
  const agent = createAgentClient()
  const swarm = swarmAgentFromGrpc(agent)
  try {
    // A service still pulling its image has no container to be found by.
    if (app) {
      await removeComposeSwarmServices(swarm, [runtimeServiceName(app)], true).catch((err) => {
        if (!SWARM_INACTIVE.test(errToString(err))) throw err
      })
    }
    const wait = { agent, appId, serviceNames: [] }
    const left = await waitForAppContainersGone({ ...wait, timeoutMs: 0 })
    if (!left.gone) {
      // An interrupted deployment can leave services the app row never recorded.
      // Swarm names a task container <service>.<slot>.<task>.
      const services = new Set(
        left.remaining.flatMap((name) => name.match(/^(ploydok-app-[a-z0-9-]+)\.\d+\./)?.[1] ?? [])
      )
      await removeComposeSwarmServices(swarm, [...services], true)
      const { gone, remaining } = await waitForAppContainersGone(wait)
      if (!gone) throw new Error(`containers still present: ${remaining.join(", ")}`)
    }
  } finally {
    agent.close()
  }
  // A preview deployment records its container only once it is healthy.
  const { containers } = await getSharedAgent().listContainers({ kindFilter: "preview" })
  for (const container of containers) {
    if (container.appId !== appId) continue
    try {
      await getSharedAgent().containerRemove({
        containerId: container.id,
        force: true,
        removeVolumes: false,
      })
    } catch (err) {
      if (!isNotFound(toAgentError(err))) throw err
    }
  }
}

function activePreviews(db: Db, appId: string) {
  return db
    .select({ prNumber: preview_deployments.pr_number })
    .from(preview_deployments)
    .where(
      and(eq(preview_deployments.app_id, appId), ne(preview_deployments.status, "torn_down"))
    )
}

const DEPLOY_STOP_TIMEOUT_MS = 60_000
const DEPLOY_STILL_RUNNING =
  "A deployment of this app is still running. Try again once it has stopped."

/** A deployment still in progress would create the workloads again after the
 * stop. Cancelling makes it undo its own changes, then release its lease. */
async function stopActiveDeployment(db: Db, appId: string): Promise<void> {
  const deadline = Date.now() + DEPLOY_STOP_TIMEOUT_MS
  for (;;) {
    // Repeated: a request queued meanwhile can take the lease that was freed.
    await db
      .update(builds)
      .set({
        cancel_requested_at: new Date(),
        status: "cancelled",
        finished_at: new Date(),
        error_message: "The app is being deleted",
      })
      .where(
        and(eq(builds.app_id, appId), inArray(builds.status, ["pending", "running"]))
      )
    if (await claimAppForDeletion(db, appId)) return
    if (Date.now() >= deadline) throw new Error(DEPLOY_STILL_RUNNING)
    await new Promise((resolve) => setTimeout(resolve, 1_000))
  }
}

/** Both single-app jobs and workspace deletion clean up the same runtime.
 * The caller owns the database transaction and project network teardown.
 * Throws unless every workload is gone. `keepStorage` (workspace deletion,
 * which can still roll back) leaves `purgeAppStorage` to the caller. */
export async function removeAppRuntime(
  db: Db,
  opts: DeleteAppOptions,
  keepStorage = false
): Promise<DeleteAppResult> {
  const { appId } = opts
  const deleteImages = opts.deleteImages ?? true
  const dockerCleanup = opts.dockerCleanup ?? true
  const deleteBuildArtifacts = opts.deleteBuildArtifacts ?? true
  const deleteCaddyRoutes = opts.deleteCaddyRoutes ?? true

  const result: DeleteAppResult = {
    appId,
    steps: {
      containers: { ok: true },
      registry: { ok: true, tagsDeleted: 0 },
      localImages: { ok: true },
      caddy: { ok: true },
      buildArtifacts: { ok: true },
      staticArtifacts: { ok: true },
      appVolumes: { ok: true },
      dbCascade: { ok: true },
    },
  }

  // 1. Stop + remove Swarm services and leftover blue/green containers.
  if (dockerCleanup) {
    const claim = async () => {
      if (!(await claimAppForDeletion(db, appId))) throw new Error(DEPLOY_STILL_RUNNING)
    }
    try {
      await claim()
      const { stopSwarmApp } = await import("../swarm-runner.js")
      await stopSwarmApp(appId, db)
      const { stopApp } = await import("../runner.js")
      await stopApp(appId, db, { strict: true })
      // An operation may have taken the lease while the workloads stopped.
      await claim()
      await assertWorkloadsGone(db, appId)
    } catch (err) {
      log.error({ appId, err }, "workloads could not be stopped, nothing deleted")
      throw new Error(
        `Unable to stop application workloads, nothing was deleted: ${errToString(err)}`,
        { cause: err }
      )
    }
  }

  // 2. Wipe only this app's normal and preview repositories. Retention GC
  // protects rollback images, so it must not be used for permanent deletion.
  // Blob reclamation belongs to scheduled registry GC, never this cascade.
  if (deleteImages && !dockerCleanup) {
    result.steps.registry.kept = true
    result.steps.localImages = { ok: true, kept: true }
  } else if (deleteImages) {
    const repo = imageRepoForApp(appId)
    const registryErrors: string[] = []
    const localErrors: string[] = []
    const registries = new Set([
      env.PLOYDOK_REGISTRY_URL.replace(/^https?:\/\//, ""),
      env.PLOYDOK_REGISTRY_PUSH_URL.replace(/^https?:\/\//, ""),
    ])
    for (const repository of [repo, `preview-${repo}`]) {
      try {
        const cleanup = await deleteRepository(repository)
        result.steps.registry.tagsDeleted += cleanup.tagsDeleted
        registryErrors.push(...cleanup.errors)
      } catch (err) {
        registryErrors.push(`${repository}: ${errToString(err)}`)
      }
      for (const registry of registries) {
        const image = `${registry}/${repository}`
        try {
          await removeImageWithRetry(image)
        } catch (err) {
          localErrors.push(`${image}: ${errToString(err)}`)
        }
      }
    }
    if (registryErrors.length) {
      result.steps.registry.ok = false
      result.steps.registry.error = registryErrors.join("; ")
    }
    if (localErrors.length) {
      result.steps.localImages = { ok: false, error: localErrors.join("; ") }
    }
  }

  // 3. Caddy routes. Stopping the workloads already removed them.
  if (deleteCaddyRoutes && !dockerCleanup) {
    try {
      await removeAppRoutes(db, appId, new CaddyClient())
      for (const { prNumber } of await activePreviews(db, appId)) {
        await getSharedCaddy().removeRoute(previewResourceId(appId, prNumber))
      }
    } catch (err) {
      result.steps.caddy = { ok: false, error: errToString(err) }
      log.warn({ appId, err }, "caddy cleanup failed (continuing)")
    }
  }

  // 4. Build artifacts on disk.
  if (deleteBuildArtifacts) {
    try {
      const dir = path.join(env.PLOYDOK_BUILD_DIR, appId)
      await rm(dir, { recursive: true, force: true })
    } catch (err) {
      result.steps.buildArtifacts = { ok: false, error: errToString(err) }
      log.warn({ appId, err }, "build-artifacts cleanup failed (continuing)")
    }
  }

  if (!dockerCleanup) {
    // The workloads were left running on these files.
    result.steps.staticArtifacts = { ok: true, kept: true }
    result.steps.appVolumes = { ok: true, kept: true }
  } else if (!keepStorage) {
    const [app] = await db
      .select({ slug: apps.slug })
      .from(apps)
      .where(eq(apps.id, appId))
      .limit(1)
    if (app) Object.assign(result.steps, await purgeAppStorage({ id: appId, slug: app.slug }))
  }
  return result
}

/**
 * Delete the app row. Returns its project when nothing uses the project networks
 * anymore. Apps are deleted in parallel: without the lock on the project, the
 * last two would each see the other one and leave the networks behind.
 */
export async function deleteAppRow(db: Db, appId: string): Promise<string | null> {
  return db.transaction(async (tx) => {
    const [app] = await tx
      .select({ project_id: apps.project_id })
      .from(apps)
      .where(eq(apps.id, appId))
      .limit(1)
    if (app)
      await tx
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.id, app.project_id))
        .for("update")
    await tx.delete(apps).where(eq(apps.id, appId))
    if (!app) return null
    return (await projectHasRemainingNetworkConsumers(tx, app.project_id, appId))
      ? null
      : app.project_id
  })
}

/**
 * Handler for the `app.delete.requested` job (Wave 2 DB-anchored).
 * Payload: { jobId }.
 */
export async function handleDeleteApp(
  db: Db,
  job: { id: string; payload: unknown }
): Promise<DeleteAppResult | undefined> {
  const rawPayload =
    typeof job.payload === "string" ? JSON.parse(job.payload) : job.payload
  const payload = DeleteAppPayloadSchema.parse(rawPayload)

  if (!payload.jobId) {
    if (payload.appId) {
      auditUnauthorized({
        jobName: "app.delete.requested",
        jobId: job.id,
        payload,
        reason: "legacy payload format: drop after queue drain",
      })
      return
    }

    auditUnauthorized({
      jobName: "app.delete.requested",
      jobId: job.id,
      payload,
      reason: "jobId missing from payload",
    })
    return
  }

  const claimed = await claimQueuedRow<typeof app_delete_jobs.$inferSelect>({
    db,
    table: app_delete_jobs,
    id: payload.jobId,
  })

  if (!claimed) {
    auditUnauthorized({
      jobName: "app.delete.requested",
      jobId: job.id,
      payload,
      reason: "app_delete_job row not found or not pending",
    })
    return
  }

  auditClaimed({
    jobName: "app.delete.requested",
    jobId: job.id,
    rowId: payload.jobId,
    actor: claimed.requested_by_user_id,
    source: claimed.source,
  })

  const appId = claimed.app_id
  const jobId = payload.jobId
  const opts = (claimed.options ?? {}) as {
    deleteImages?: boolean
    dockerCleanup?: boolean
    deleteBuildArtifacts?: boolean
    deleteCaddyRoutes?: boolean
  }

  log.info({ appId, jobId: payload.jobId }, "delete-app cascade started")

  const finalize = async (
    status: "succeeded" | "failed",
    errorMessage?: string
  ) => {
    await db
      .update(app_delete_jobs)
      .set({
        status,
        finished_at: new Date(),
        ...(errorMessage ? { error_message: errorMessage } : {}),
      })
      .where(eq(app_delete_jobs.id, jobId))
    if (status === "succeeded") return
    // The app is still there. "deleting" locks it in the interface.
    await db
      .update(apps)
      .set({ status: "failed", updated_at: new Date() })
      .where(and(eq(apps.id, appId), eq(apps.status, "deleting")))
  }

  try {
    await stopActiveDeployment(db, appId)
    if (opts.dockerCleanup ?? true) {
      for (const { prNumber } of await activePreviews(db, appId)) {
        await handlePreviewTeardown(db, { appId, prNumber })
      }
    }
    const result = await removeAppRuntime(db, { ...opts, appId })

    // Without the app row, nothing would lead back to the remaining data.
    if (!result.steps.appVolumes.ok) {
      result.steps.dbCascade = { ok: false, error: "app kept: its volumes were not erased" }
      await finalize("failed", stepNotes(result))
      return result
    }

    // 4b. While the app row still says what was published at Cloudflare.
    try {
      const leftovers = await removeAppFromCloudflare(db, appId)
      if (leftovers.length)
        result.steps.cloudflare = { ok: false, error: leftovers.join("; ") }
    } catch (err) {
      result.steps.cloudflare = { ok: false, error: errToString(err) }
    }
    if (result.steps.cloudflare)
      log.warn(
        { appId, error: result.steps.cloudflare.error },
        "cloudflare cleanup incomplete (continuing)"
      )

    // 5. DB cascade: deleting the apps row removes builds/env_vars/domains
    //    via the existing FK constraints (onDelete: 'cascade').
    let unusedProjectId: string | null = null
    try {
      unusedProjectId = await deleteAppRow(db, appId)
    } catch (err) {
      result.steps.dbCascade = { ok: false, error: errToString(err) }
      log.error({ appId, err }, "db cascade delete failed")
    }

    // 6. Both project networks, once their last consumer is gone. Runtime
    //    endpoints also guard overlay removal, and periodic ingress
    //    reconciliation retries overlay failures.
    if (unusedProjectId) {
      try {
        await removeProjectNetworks(getSharedAgent(), db, unusedProjectId)
      } catch (err) {
        log.warn({ appId, err }, "project-network cleanup failed (non-fatal)")
      }
    }

    log.info({ appId, result }, "delete-app cascade finished")

    // The app is deleted once its row is gone: leftover cleanup steps are
    // warnings recorded on the job, not a failed deletion.
    const finalStatus = result.steps.dbCascade.ok ? "succeeded" : "failed"
    await finalize(finalStatus, stepNotes(result))
    return result
  } catch (err) {
    await finalize("failed", errToString(err))
    throw err
  }
}
