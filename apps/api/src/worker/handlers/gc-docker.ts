// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Daily Docker cleanup. The agent owns the fixed host Docker policy; this
 * handler additionally reclaims Ploydok's dedicated BuildKit and local caches.
 * Every sub-step is retained in `system_jobs.result`, and the first failure is
 * persisted then rethrown for BullMQ rather than being hidden.
 */
import { eq, inArray } from "drizzle-orm"
import { builds, createRedis, system_jobs } from "@ploydok/db"
import type { Db } from "@ploydok/db"
import { DockerCleanupBodySchema } from "@ploydok/shared"
import type { DockerCleanupSelection } from "@ploydok/shared"
import type { DockerCleanupResponse } from "@ploydok/agent-proto"
import { getSharedAgent } from "../../debug/singletons"
import { claimQueuedRow } from "../queue-claim"
import { auditClaimed, auditUnauthorized } from "../queue-audit"
import {
  buildCacheRetention,
  cleanupBuildCaches,
  pruneBuildKitCache,
} from "../jobs/cleanup-build-caches"
import { env } from "../../env"
import { StillRunningError, acquireGate } from "../build-cleanup-gate"
import { COLLECTION_MAX_MS, runtimeGarbageCollect } from "../registry"
import { notifyPlatform } from "../../notify/platform"

/** What a finished cleanup removed, or null when there was nothing to remove. */
export function cleanupSummary(
  result: Record<string, unknown>
): { containers: number; images: number; freedBytes: number } | null {
  const count = (stage: string, key: string): number =>
    Number((result[stage] as Record<string, unknown> | undefined)?.[key] ?? 0)
  const summary = {
    containers: count("docker", "stoppedContainersDeleted"),
    images: count("docker", "unusedImagesDeleted"),
    freedBytes:
      count("docker", "imagesSpaceReclaimedBytes") +
      count("docker", "builderCacheSpaceReclaimedBytes") +
      count("localCaches", "removedBytes") +
      count("registry", "freedBytes"),
  }
  return Object.values(summary).some((value) => value > 0) ? summary : null
}

/** Gate TTL is 60s; renew at 20s to leave two full retries of margin. */
export const DOCKER_CLEANUP_GATE_TTL_MS = 60_000
export const DOCKER_CLEANUP_GATE_HEARTBEAT_MS = 20_000

export async function persistDockerCleanupProgress(
  db: Db,
  jobId: string,
  result: Record<string, unknown>
): Promise<void> {
  await db.update(system_jobs).set({ result }).where(eq(system_jobs.id, jobId))
}

const NOT_SELECTED = { status: "not_selected" }

export async function cleanDocker(
  selection: DockerCleanupSelection | undefined
): Promise<Record<string, unknown>> {
  const agent = getSharedAgent()
  if (!selection) return summarize(await agent.dockerCleanup({}))
  const buildCache = selection.caches.includes("docker")
  if (
    !buildCache &&
    selection.containers.length + selection.images.length + selection.networks.length === 0
  )
    return NOT_SELECTED
  const { cleaned, skipped } = await agent.dockerCleanupSelected({
    containerIds: selection.containers,
    imageIds: selection.images,
    networkIds: selection.networks,
    buildCache,
  })
  if (!cleaned) throw new Error("agent returned no cleanup result")
  return {
    ...summarize(cleaned),
    skippedCount: skipped.length,
    skipped: skipped.slice(0, 100),
  }
}

function summarize(docker: DockerCleanupResponse): Record<string, unknown> {
  return {
    status: "succeeded",
    stoppedContainersDeleted: docker.stoppedContainersDeleted,
    unusedImagesDeleted: docker.unusedImagesDeleted,
    imagesSpaceReclaimedBytes: docker.imagesSpaceReclaimedBytes,
    builderCacheSpaceReclaimedBytes: docker.builderCacheSpaceReclaimedBytes,
    unusedNetworksDeleted: docker.unusedNetworksDeleted,
  }
}

interface DockerCleanupPayload {
  id?: string
  data: unknown
}

export async function handleDockerCleanupJob(
  db: Db,
  job: DockerCleanupPayload
): Promise<void> {
  const { jobId } = job.data as { jobId?: string }
  if (!jobId) {
    auditUnauthorized({
      jobName: "gc.docker.requested",
      jobId: job.id ?? "",
      payload: job.data,
      reason: "legacy payload (no jobId) — drop after queue drain",
    })
    return
  }
  const claimed = await claimQueuedRow<typeof system_jobs.$inferSelect>({
    db,
    table: system_jobs,
    id: jobId,
  })
  if (!claimed) {
    auditUnauthorized({
      jobName: "gc.docker.requested",
      jobId: job.id ?? "",
      payload: job.data,
      reason: "no matching pending system_jobs row (already running or completed)",
    })
    return
  }
  auditClaimed({
    jobName: "gc.docker.requested",
    jobId: job.id ?? "",
    rowId: jobId,
    actor: claimed.requested_by_user_id,
    source: claimed.source,
  })

  const lock = await acquireGate(createRedis(env.REDIS_URL), "writer")
  if (!lock) {
    await db
      .update(system_jobs)
      .set({
        status: "cancelled",
        finished_at: new Date(),
        result: { skipped: "another Docker cleanup is running" },
      })
      .where(eq(system_jobs.id, jobId))
    return
  }

  let leaseLost = false
  let stillRunning = false
  const heartbeat = setInterval(() => {
    void lock.renew().then((owned) => { if (!owned) leaseLost = true })
  }, DOCKER_CLEANUP_GATE_HEARTBEAT_MS)
  const fence = async (forMs?: number) => {
    if (leaseLost || !(await lock.renew(forMs))) {
      leaseLost = true
      throw new Error("Docker cleanup lease lost")
    }
  }

  try {
    const { selection } = DockerCleanupBodySchema.parse(claimed.options)
    const cleansCache = (cache: "local" | "buildkit" | "registry") =>
      !selection || selection.caches.includes(cache)
    const activeBuildRows = await db
      .select({ app_id: builds.app_id })
      .from(builds)
      .where(inArray(builds.status, ["pending", "running"]))
    const activeAppIds = new Set(activeBuildRows.map((row) => row.app_id))
    const result: Record<string, unknown> = {
      activeBuildAppsSkipped: activeAppIds.size,
      docker: { status: activeAppIds.size ? "skipped_active_builds" : "pending" },
      localCaches: { status: activeAppIds.size ? "skipped_active_builds" : "pending" },
      dedicatedBuildKit: { status: activeAppIds.size ? "skipped_active_builds" : "pending" },
      registry: { status: activeAppIds.size ? "skipped_active_builds" : "pending" },
    }
    const persist = async () => {
      await persistDockerCleanupProgress(db, jobId, result)
    }
    await persist()
    // A running build may be reading its local cache or BuildKit metadata.
    // Skip *all* destructive cache pruning for this pass; next scheduled run
    // resumes once the durable build state is idle.
    if (activeAppIds.size > 0) {
      await db
        .update(system_jobs)
        .set({ status: "succeeded", finished_at: new Date(), result })
        .where(eq(system_jobs.id, jobId))
      return
    }
    await fence()
    result.docker = await cleanDocker(selection)
    await persist()
    await fence()
    if (cleansCache("local")) {
      const local = await cleanupBuildCaches({ activeAppIds })
      result.localCaches = {
        status: "succeeded",
        removedDirs: local.removedDirs,
        removedBytes: local.removedBytes,
        skippedActiveApps: local.skippedActiveApps,
      }
    } else {
      result.localCaches = NOT_SELECTED
    }
    await persist()
    await fence(COLLECTION_MAX_MS)
    // Layers no image refers to any more. Which images are kept is not decided
    // here. This job already holds the gate that excludes publications.
    result.registry = cleansCache("registry")
      ? await runtimeGarbageCollect()
      : NOT_SELECTED
    await persist()
    await fence()
    if (cleansCache("buildkit")) {
      const dedicated = await pruneBuildKitCache(await buildCacheRetention(db))
      if (!dedicated.ok) {
        result.dedicatedBuildKit = { status: "failed", error: dedicated.error ?? "unknown" }
        await persist()
        throw new Error(dedicated.error ?? "dedicated BuildKit cleanup failed")
      }
      result.dedicatedBuildKit = { status: "succeeded", output: (dedicated.output ?? "").slice(0, 10_000) }
    } else {
      result.dedicatedBuildKit = NOT_SELECTED
    }
    await db
      .update(system_jobs)
      .set({
        status: "succeeded",
        finished_at: new Date(),
        result,
      })
      .where(eq(system_jobs.id, jobId))
    const summary = cleanupSummary(result)
    if (summary)
      await notifyPlatform(
        db,
        "system.cleanup.completed",
        `Docker cleanup: ${summary.containers} containers and ${summary.images} images removed`,
        summary
      )
  } catch (err) {
    stillRunning = err instanceof StillRunningError
    await db
      .update(system_jobs)
      .set({
        status: "failed",
        finished_at: new Date(),
        error_message:
          err instanceof Error ? err.message.slice(0, 1000) : String(err),
      })
      .where(eq(system_jobs.id, jobId))
    const reason = err instanceof Error ? err.message.slice(0, 200) : String(err)
    await notifyPlatform(
      db,
      "system.cleanup.failed",
      `Docker cleanup failed: ${reason}`,
      { reason }
    )
    throw err
  } finally {
    clearInterval(heartbeat)
    // Compare-and-delete prevents an expired lock holder from deleting a
    // newer owner's lock. Do not hide release failures. A collection that
    // outlived its call keeps the lock until it expires.
    if (!stillRunning) await lock.release()
  }
}
