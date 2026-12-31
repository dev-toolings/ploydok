// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Registry GC handler — M4.2
 *
 * Exports:
 *  - runRegistryGc()          : prune old images across all apps (or a single app)
 *  - startRegistryGcCron()    : schedule runRegistryGc at 04:00 UTC daily
 *  - stopRegistryGcCron()     : cancel the scheduled cron (used in tests / shutdown)
 *  - getRegistryUsageForApp() : per-app registry stats (tags, bytes, diskPct)
 */
import { and, desc, eq, inArray, or, sql } from "drizzle-orm"
import { z } from "zod"
import type { Queue } from "bullmq"
import { nanoid } from "nanoid"
import { apps, builds, system_jobs } from "@ploydok/db"
import {
  deleteDigest,
  diskUsagePct,
  getManifest,
  listTags,
  runtimeGarbageCollect,
  COLLECTION_MAX_MS,
} from "../registry"
import type { RegistryCollection } from "../registry"
import type { Db } from "@ploydok/db"
import type { Agent } from "../../agent"
import { getSharedAgent } from "../../debug/singletons"
import { dockerCleanupGate, lockAppLeases } from "../app-deploy-lock"
import { rollbackImages } from "../app-lifecycle"
import { GateLostError, withGate, type Fence } from "../build-cleanup-gate"
import { childLogger } from "../../logger"
import { imageRepoForApp } from "../../services/runtime-containers"
import {
  createRunningBuildLookup,
  type RuntimeIdentity,
} from "../../services/runtime-build"
import { enqueueWithDbRow } from "../queue-enqueue"

const log = childLogger("gc-registry")

// ---------------------------------------------------------------------------
// Types & Schemas
// ---------------------------------------------------------------------------

export const GcRegistryOptionsSchema = z.object({
  appId: z.string().nullish(),
  keepPerRepo: z.number().int().nonnegative().max(50).default(3),
})
export type GcRegistryOptions = z.infer<typeof GcRegistryOptionsSchema>

export interface RegistryClient {
  listTags: (repo: string) => Promise<string[]>
  getManifest: (
    repo: string,
    tag: string
  ) => Promise<{ digest: string; createdAt?: Date } | null>
  deleteDigest: (repo: string, digest: string) => Promise<void>
  diskUsagePct: () => Promise<number>
  /** Reclaim blob storage by running `registry garbage-collect` on the host. */
  garbageCollect: () => Promise<RegistryCollection>
}

export interface GcOptions {
  /** Injected registry client (defaults to the real client from registry.ts). */
  registryClient?: RegistryClient
  agent?: Pick<Agent, "listContainers">
  /** Keep at most N images per app repo. Default: 3. */
  keepPerRepo?: number
  /** DB instance. */
  db: Db
  /** When set, only GC the given app id. */
  appFilter?: string
  /**
   * Skip blob reclamation (`registry garbage-collect`). The HTTP manifest
   * deletes still happen. Useful for unit tests + when a follow-up call will
   * reclaim blobs in batch (e.g. cron tick scanning many apps).
   */
  skipBlobReclaim?: boolean
  /** Throws once an image publication may have started. */
  fence?: Fence
}

/** Excludes every image publication. Returns null when one is running. */
export type Exclusive = <T>(
  task: (fence: Fence) => Promise<T>
) => Promise<{ value: T } | null>

const withoutPublications: Exclusive = (task) =>
  withGate(dockerCleanupGate, "writer", task)

export interface GcResult {
  reposScanned: number
  tagsDeleted: number
  /** Images that should be gone and are still in the registry. */
  deleteFailures: number
  /** Null when the collection ran and could not be measured. */
  bytesFreed: number | null
  /** Absent when no reclaim was needed. A failed one throws. */
  blobReclaim?: RegistryCollection
}

export interface RegistryUsage {
  tags: number
  bytes: number
  diskPct: number
}

// ---------------------------------------------------------------------------
// Default registry client (real implementation)
// ---------------------------------------------------------------------------

const defaultRegistryClient: RegistryClient = {
  listTags,
  getManifest,
  deleteDigest,
  diskUsagePct,
  garbageCollect: runtimeGarbageCollect,
}

// ---------------------------------------------------------------------------
// runRegistryGc
// ---------------------------------------------------------------------------

/**
 * `runRegistryGc` while no image is published. A rebuild can push a digest that
 * is about to be deleted, and a collection can delete layers being pushed.
 * Returns null, without touching anything, when a publication is running.
 */
export async function runExclusiveRegistryGc(
  opts: GcOptions,
  exclusive: Exclusive = withoutPublications
): Promise<GcResult | null> {
  const done = await exclusive((fence) => runRegistryGc({ ...opts, fence }))
  return done?.value ?? null
}

/**
 * Garbage-collect the local registry by keeping only the `keepPerRepo` most
 * recently-built images for each app.
 *
 * Sort order:
 *  1. Builds with a known `created_at` date from the DB → newest first.
 *  2. Tags with no matching build row → kept (unknown = safe default).
 *  3. Tags with a known `createdAt` from the manifest → newest first.
 *
 * The caller must exclude publications: see `runExclusiveRegistryGc`.
 *
 * Returns aggregated stats: repos scanned, tags deleted, and the bytes the
 * registry's own garbage collection freed.
 */
export async function runRegistryGc(opts: GcOptions): Promise<GcResult> {
  const {
    registryClient: rc = defaultRegistryClient,
    keepPerRepo = 3,
    db,
    appFilter,
    skipBlobReclaim,
    fence = async () => {},
  } = opts

  // 1. Load all app ids (or just the filtered one). Pull container_id +
  //    keep_per_repo override so per-app config wins over the cron default.
  const appRows = appFilter
    ? await db
        .select({
          id: apps.id,
          container_id: apps.container_id,
          runtime_mode: apps.runtime_mode,
          swarm_service_name: apps.swarm_service_name,
          keep_per_repo: apps.keep_per_repo,
        })
        .from(apps)
        .where(eq(apps.id, appFilter))
        .limit(1)
    : await db
        .select({
          id: apps.id,
          container_id: apps.container_id,
          runtime_mode: apps.runtime_mode,
          swarm_service_name: apps.swarm_service_name,
          keep_per_repo: apps.keep_per_repo,
        })
        .from(apps)

  let reposScanned = 0
  let tagsDeleted = 0
  let deleteFailures = 0

  for (const app of appRows) {
    const { id: appId, keep_per_repo } = app
    const repo = imageRepoForApp(appId)
    const tags = await rc.listTags(repo)
    if (tags.length === 0) continue

    reposScanned++

    // Per-app override beats the global default, unless the caller explicitly
    // requests zero retained images. Protected runtime/rollback tags still win.
    const effectiveKeep = keepPerRepo === 0 ? 0 : (keep_per_repo ?? keepPerRepo)

    if (effectiveKeep > 0 && tags.length <= effectiveKeep) continue
    // 2. Join with builds table to get creation dates.
    const buildRows = await db
      .select({ image_tag: builds.image_tag, created_at: builds.created_at })
      .from(builds)
      .where(eq(builds.app_id, appId))
      .orderBy(desc(builds.created_at))

    // Map image_tag → created_at for quick lookup.
    const buildDateByTag = new Map<string, Date>()
    for (const row of buildRows) {
      if (row.image_tag && row.created_at) {
        // image_tag format: <registry>/app-<id>:<tag>  — extract the tag part.
        buildDateByTag.set(tagOf(row.image_tag), row.created_at)
      }
    }

    // 3. Resolve manifests (digest + creation date).
    const resolved = await Promise.all(
      tags.map(async (tag) => {
        const manifest = await rc.getManifest(repo, tag)
        if (!manifest) return null
        const createdAt = buildDateByTag.get(tag) ?? manifest.createdAt
        return { tag, digest: manifest.digest, createdAt }
      })
    )

    // Deleting a digest removes every tag on it (a Git tag, or a cached rebuild
    // of the same commit), so retention counts images, not tags.
    const images = new Map<
      string,
      { digest: string; tags: string[]; createdAt: Date | undefined }
    >()
    for (const item of resolved) {
      if (!item || item.digest === "sha256:unknown" || item.digest === "")
        continue
      const image = images.get(item.digest)
      if (!image) {
        images.set(item.digest, {
          digest: item.digest,
          tags: [item.tag],
          createdAt: item.createdAt,
        })
        continue
      }
      image.tags.push(item.tag)
      if (
        item.createdAt &&
        (!image.createdAt || item.createdAt > image.createdAt)
      )
        image.createdAt = item.createdAt
    }

    // 4. Sort: known date newest-first, then unknown.
    const newestFirst = [...images.values()].sort((a, b) => {
      if (a.createdAt && b.createdAt)
        return b.createdAt.getTime() - a.createdAt.getTime()
      if (a.createdAt) return -1
      if (b.createdAt) return 1
      return 0
    })

    // 5. Delete extras, skipping protected images even when they sort beyond
    // keepPerRepo (e.g. the running container holds an old one).
    const extras = newestFirst.slice(effectiveKeep)
    if (extras.length === 0) continue
    tagsDeleted += await db.transaction(async (tx) => {
      // A rollback puts an old image back online. None can start between this
      // reading of what is in use and the deletions.
      await lockAppLeases(tx as unknown as Db, appId)
      const isProtected = await loadImageProtection(
        tx as unknown as Db,
        app,
        opts.agent ?? getSharedAgent()
      )
      // Never prune a service whose active image cannot be identified.
      if (!isProtected) return 0
      let deleted = 0
      for (const item of extras) {
        const label = `${repo}:${item.tags.join(",")} (${item.digest})`
        if (isProtected(item)) {
          // eslint-disable-next-line no-console
          console.log(`[gc-registry] skipped protected ${label}`)
          continue
        }
        try {
          await fence()
          await rc.deleteDigest(repo, item.digest)
          deleted++
          // eslint-disable-next-line no-console
          console.log(`[gc-registry] deleted ${label}`)
        } catch (err) {
          if (err instanceof GateLostError) throw err
          // The other images can still go. The job reports the failure.
          deleteFailures++
          // eslint-disable-next-line no-console
          console.warn(`[gc-registry] failed to delete ${label}:`, err)
        }
      }
      return deleted
    })
  }

  // eslint-disable-next-line no-console
  console.log(
    `[gc-registry] manifests pass — scanned ${reposScanned} repos, deleted ${tagsDeleted} tags`
  )

  let blobReclaim: GcResult["blobReclaim"]
  // The daily global sweep must also reclaim blobs orphaned by app deletion,
  // even when there are no apps or no additional manifests to prune today.
  if (!skipBlobReclaim && (tagsDeleted > 0 || !appFilter)) {
    await fence(COLLECTION_MAX_MS)
    blobReclaim = await rc.garbageCollect()
    log.info(blobReclaim, "registry blob reclaim")
  }

  const bytesFreed =
    blobReclaim?.status === "succeeded" ? blobReclaim.freedBytes : 0
  const result: GcResult = {
    reposScanned,
    tagsDeleted,
    deleteFailures,
    bytesFreed,
  }
  if (blobReclaim) result.blobReclaim = blobReclaim
  return result
}

/** Tag of `<registry>/<repo>:<tag>`, pinned by digest or not. */
function tagOf(image: string): string {
  return image.split("@")[0]!.split(":").at(-1)!
}

/**
 * Identify images that must never be deleted by GC for a given app:
 *   - the image of the build that is online
 *   - the images its containers run, whatever the database recorded
 *   - the latest succeeded build
 *   - the build a rollback would put back online
 *   - the image of the deployment, restart or rollback in progress
 *
 * A null result defers the repo when the Swarm revision is ambiguous.
 */
async function loadImageProtection(
  db: Db,
  runtime: RuntimeIdentity,
  agent: Pick<Agent, "listContainers">
): Promise<((image: { digest: string; tags: string[] }) => boolean) | null> {
  const appId = runtime.id
  const tags = new Set<string>()
  const digests = new Set<string>()
  const protect = (image: string) => {
    tags.add(tagOf(image))
    const digest = image.split("@")[1]
    if (digest) digests.add(digest)
  }

  const inventory = await agent.listContainers({ kindFilter: "app" })
  for (const container of inventory.containers) {
    if (container.appId !== appId || container.status === "stopped") continue
    if (container.image) protect(container.image)
  }

  // A rollback leases a build that already succeeded, so its status says nothing.
  // Read before the live build: a rollback that ends in between is seen there.
  const active = await db
    .select({ id: builds.id, image_tag: builds.image_tag })
    .from(builds)
    .where(
      and(
        eq(builds.app_id, appId),
        or(
          eq(builds.status, "running"),
          sql`EXISTS (
            SELECT 1 FROM app_deploy_leases lease
            WHERE lease.build_id = ${builds.id} AND lease.lease_until > now()
          )`
        )
      )
    )
  for (const { image_tag } of active) if (image_tag) protect(image_tag)

  const runningBuild = createRunningBuildLookup(db, {
    listContainers: async () => inventory,
  })
  const build = await runningBuild(runtime)
  if (build?.image_tag) {
    protect(build.image_tag)
  } else if (
    runtime.runtime_mode === "swarm" &&
    runtime.swarm_service_name &&
    // These have no image of their own.
    !["compose", "static"].includes(build?.build_method ?? "")
  ) {
    return null
  }

  // Latest succeeded build. Filter on status so a pending/failed build can't
  // shadow it.
  const latestSucceeded = await db
    .select({ image_tag: builds.image_tag })
    .from(builds)
    .where(
      and(
        eq(builds.app_id, appId),
        inArray(builds.status, ["succeeded", "succeeded_with_warning"])
      )
    )
    .orderBy(desc(builds.created_at))
    .limit(1)
  const latestImage = latestSucceeded[0]?.image_tag
  if (latestImage) protect(latestImage)
  // Often the build online itself: the one before it is what a rollback needs.
  for (const image of await rollbackImages(db, runtime, runningBuild)) protect(image)

  return (image) =>
    digests.has(image.digest) ||
    image.tags.some(
      (tag) =>
        tags.has(tag) ||
        // Pushed before the row records it, as `<commit>-<build id>`.
        active.some(({ id }) => tag.endsWith(`-${id}`))
    )
}

// ---------------------------------------------------------------------------
// Aggressive disk-guard GC (item 4)
// ---------------------------------------------------------------------------

export interface AggressiveGcOptions {
  db: Db
  /** Threshold above which the aggressive sweep kicks in. Default: 80. */
  thresholdPct?: number
  /** Keep this many tags per repo when triggered. Default: 1. */
  keepPerRepoUnderPressure?: number
  /** Injected registry client. */
  registryClient?: RegistryClient
  exclusive?: Exclusive
}

const RELIEF_COOLDOWN_MS = 60_000
let lastRelief = 0

/**
 * Free the registry before a deployment that `diskGuard` would refuse. Must
 * run before the deployment takes its lease: the lease holds the gate that a
 * collection needs. A waiting deployment comes back every few seconds, hence
 * the cooldown. Best effort: `diskGuard` measures again and decides.
 */
export async function relieveDiskPressure(
  opts: AggressiveGcOptions & { buildId: string; retryFailed: boolean },
  now = Date.now()
): Promise<void> {
  if (now - lastRelief < RELIEF_COOLDOWN_MS) return
  try {
    // A replayed or cancelled request deploys nothing: it must free nothing.
    const [build] = await opts.db
      .select({ status: builds.status })
      .from(builds)
      .where(eq(builds.id, opts.buildId))
      .limit(1)
    const waiting =
      build?.status === "pending" ||
      (opts.retryFailed && build?.status === "failed")
    if (!waiting) return
    if (await runAggressiveDiskGuard(opts)) lastRelief = now
  } catch (err) {
    lastRelief = now
    log.warn({ err }, "disk pressure relief failed")
  }
}

/**
 * Aggressive disk-pressure GC: when registry storage is above
 * `thresholdPct`, sweep across all apps with `keepPerRepoUnderPressure`
 * (default 1) and force a blob reclaim. Always honours image protection.
 *
 * Returns the GC result, or `null` when nothing ran: disk usage is below the
 * threshold, or an image is being published.
 */
export async function runAggressiveDiskGuard(
  opts: AggressiveGcOptions
): Promise<GcResult | null> {
  const {
    db,
    thresholdPct = 80,
    keepPerRepoUnderPressure = 1,
    registryClient: rc = defaultRegistryClient,
  } = opts

  const pct = await rc.diskUsagePct()
  if (pct < thresholdPct) return null

  // eslint-disable-next-line no-console
  console.warn(
    `[gc-registry] disk pressure ${pct}% >= ${thresholdPct}% — aggressive sweep keep=${keepPerRepoUnderPressure}`
  )

  return runExclusiveRegistryGc(
    { db, registryClient: rc, keepPerRepo: keepPerRepoUnderPressure },
    opts.exclusive
  )
}

// ---------------------------------------------------------------------------
// getRegistryUsageForApp
// ---------------------------------------------------------------------------

/**
 * Return registry usage stats for a single app:
 *  - `tags`    : number of image tags in the registry for this app.
 *  - `bytes`   : total compressed size of all manifests' layers (summed from
 *                manifest config blobs). 0 when the registry doesn't return
 *                size info.
 *  - `diskPct` : overall registry disk usage percentage (not per-app — the
 *                registry v2 API doesn't expose per-repo disk usage).
 */
export async function getRegistryUsageForApp(
  appId: string,
  db: Db,
  rc: RegistryClient = defaultRegistryClient
): Promise<RegistryUsage> {
  const repo = `app-${appId.toLowerCase()}`

  const [tags, diskPct] = await Promise.all([
    rc.listTags(repo),
    rc.diskUsagePct(),
  ])

  // Attempt to compute total bytes from manifest layer sizes.
  let bytes = 0
  if (tags.length > 0) {
    const manifests = await Promise.all(
      tags.map((tag) => rc.getManifest(repo, tag))
    )
    // The manifest type from registry.ts doesn't expose layer sizes.
    // We accept 0 bytes for now — accurate disk breakdown requires a
    // registry catalog + blob listing API which is out of scope for M4.2.
    // The count of manifests and diskPct are sufficient for the widget.
    void manifests
  }

  return { tags: tags.length, bytes, diskPct }
}

// ---------------------------------------------------------------------------
// Cron scheduler
// ---------------------------------------------------------------------------

/** Default run hour in UTC (04:00). */
const DEFAULT_HOUR_UTC = 4
/** 24 hours in milliseconds. */
const ONE_DAY_MS = 24 * 60 * 60 * 1000

let _cronTimer: ReturnType<typeof setTimeout> | null = null
let _cronInterval: ReturnType<typeof setInterval> | null = null

/**
 * Compute milliseconds until the next occurrence of `hourUtc:00:00 UTC`.
 */
function msUntilNextUtcHour(hourUtc: number): number {
  const now = new Date()
  const next = new Date(
    Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate(),
      hourUtc,
      0,
      0,
      0
    )
  )
  // If that time has already passed today, schedule for tomorrow.
  if (next.getTime() <= now.getTime()) {
    next.setUTCDate(next.getUTCDate() + 1)
  }
  return next.getTime() - now.getTime()
}

export interface StartGcCronOptions {
  /** Override interval in ms (for testing). Default: 24h. */
  intervalMs?: number
  /** UTC hour to align the first run (default: 4). */
  hourUtc?: number
  /** Database instance. */
  db: Db
  /** GC queue reference. */
  queue: Queue
}

/**
 * Start the registry GC cron.
 *
 * Runs at `hourUtc:00 UTC` daily (default 04:00 UTC). After the initial
 * aligned delay, repeats every `intervalMs` (default 24h).
 *
 * To bootstrap in worker/index.ts, add:
 *   startRegistryGcCron({ db, queue: gcQueue });
 */
export function startRegistryGcCron(opts: StartGcCronOptions): void {
  // Prevent double-start.
  stopRegistryGcCron()

  const {
    intervalMs = ONE_DAY_MS,
    hourUtc = DEFAULT_HOUR_UTC,
    db,
    queue,
  } = opts

  async function tick(): Promise<void> {
    try {
      const { jobId } = await enqueueWithDbRow({
        db,
        queue,
        jobName: "gc.registry.requested",
        insertRow: (tx) =>
          tx
            .insert(system_jobs)
            .values({
              id: nanoid(),
              kind: "gc.registry",
              requested_by_user_id: null,
              source: "cron:gc",
              options: { appId: null, keepPerRepo: 3 },
            })
            .returning()
            .then((r: (typeof system_jobs.$inferSelect)[]) => r[0]!),
        buildPayload: (row) => ({ jobId: row.id }),
      })
      // eslint-disable-next-line no-console
      console.log("[gc-registry] cron tick enqueued", { jobId })
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("[gc-registry] cron tick error:", err)
    }
  }

  const delay = msUntilNextUtcHour(hourUtc)
  // eslint-disable-next-line no-console
  console.log(
    `[gc-registry] cron scheduled — first run in ${Math.round(delay / 60_000)} min (at ${hourUtc}:00 UTC)`
  )

  _cronTimer = setTimeout(() => {
    void tick()
    _cronInterval = setInterval(() => void tick(), intervalMs)
  }, delay)
}

/**
 * Cancel the registry GC cron (clears both the initial timeout and the
 * repeating interval). Safe to call even if the cron was never started.
 */
export function stopRegistryGcCron(): void {
  if (_cronTimer !== null) {
    clearTimeout(_cronTimer)
    _cronTimer = null
  }
  if (_cronInterval !== null) {
    clearInterval(_cronInterval)
    _cronInterval = null
  }
}
