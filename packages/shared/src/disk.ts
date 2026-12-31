// SPDX-License-Identifier: AGPL-3.0-only
import { z } from "zod"

// Host disk usage and reclaim: contract between the API and the web dashboard.
// Backs the "Disk" panel: a `docker system df` breakdown plus host filesystem
// usage, and on-demand prune jobs (image / build-cache).

export const DiskUsageCategoryKindEnum = z.enum([
  "images",
  "containers",
  "volumes",
  "build_cache",
])
export type DiskUsageCategoryKind = z.infer<typeof DiskUsageCategoryKindEnum>

export const DiskUsageCategorySchema = z.object({
  kind: DiskUsageCategoryKindEnum,
  totalBytes: z.number().nonnegative(),
  reclaimableBytes: z.number().nonnegative(),
  count: z.number().int().nonnegative(),
})
export type DiskUsageCategory = z.infer<typeof DiskUsageCategorySchema>

export const DiskHostUsageSchema = z.object({
  totalBytes: z.number().nonnegative(),
  usedBytes: z.number().nonnegative(),
  freeBytes: z.number().nonnegative(),
  inodesTotal: z.number().nonnegative().nullable().default(null),
  inodesUsed: z.number().nonnegative().nullable().default(null),
})
export type DiskHostUsage = z.infer<typeof DiskHostUsageSchema>

export const CleanupCandidateSchema = z.object({
  kind: z.enum(["containers", "images", "networks", "build_cache"]),
  id: z.string(),
  name: z.string(),
  sizeBytes: z.number().nonnegative(),
  // Stopped containers which must be removed before this image can be.
  blockedBy: z.array(z.string()).default([]),
  // Image a stopped container was created from; empty for other kinds.
  image: z.string().default(""),
})
export type CleanupCandidate = z.infer<typeof CleanupCandidateSchema>

const CleanupIdsSchema = z.array(z.string().min(1).max(256)).max(5_000)

export const DockerCleanupSelectionSchema = z
  .strictObject({
    containers: CleanupIdsSchema,
    images: CleanupIdsSchema,
    networks: CleanupIdsSchema,
    caches: z.array(z.enum(["docker", "local", "buildkit", "registry"])).max(4),
  })
  .refine((selection) => Object.values(selection).some((ids) => ids.length > 0))
export type DockerCleanupSelection = z.infer<
  typeof DockerCleanupSelectionSchema
>

// Without `selection`, the cleanup covers every unused resource.
export const DockerCleanupBodySchema = z.strictObject({
  selection: DockerCleanupSelectionSchema.optional(),
})
export type DockerCleanupBody = z.infer<typeof DockerCleanupBodySchema>

export const StorageItemSchema = z.object({
  owner: z.enum(["apps", "platform", "build_cache", "shared"]),
  kind: z.enum([
    "data",
    "app_volumes",
    "static",
    "volume",
    "images",
    "containers",
    "registry",
    "build_cache",
    "build_files",
    "buildkit",
    "layers",
  ]),
  // Database, folder or volume name. Empty for a total.
  name: z.string(),
  bytes: z.number().nonnegative(),
})
export type StorageItem = z.infer<typeof StorageItemSchema>

export const DiskUsageResponseSchema = z.object({
  categories: z.array(DiskUsageCategorySchema),
  layersSizeBytes: z.number().nonnegative(),
  // Root-filesystem usage from the agent's host stats; null if unavailable.
  host: DiskHostUsageSchema.nullable(),
  // Null until the first Docker measurement completes. An empty category list
  // during that window is pending data, not a measured zero.
  refreshedAt: z.string().datetime().nullable(),
  stale: z.boolean(),
  refreshFailed: z.boolean().default(false),
  cleanupReclaimableBytes: z.number().nonnegative().nullable().default(null),
  // Null when the agent is too old to report what a cleanup would remove.
  cleanupCandidates: z.array(CleanupCandidateSchema).nullable().default(null),
  // Who uses the disk, each byte in one item. Null from an older agent.
  // `usedBytes` is the disk in use when the items were measured: the live
  // figure in `host` moves on, and the shares would no longer add up to it.
  storage: z
    .object({
      usedBytes: z.number().nonnegative(),
      items: z.array(StorageItemSchema),
    })
    .nullable()
    .default(null),
  // Layers of removed images, still in the local registry. Part of `storage`
  // and of `cleanupReclaimableBytes`. Null when it could not be measured.
  registryReclaimableBytes: z.number().nonnegative().nullable().default(null),
  topConsumers: z
    .array(
      z.object({
        kind: DiskUsageCategoryKindEnum,
        name: z.string(),
        sizeBytes: z.number().nonnegative(),
      })
    )
    .default([]),
})
export type DiskUsageResponse = z.infer<typeof DiskUsageResponseSchema>

export const DiskSampleSchema = z.object({
  measuredAt: z.string().datetime(),
  usedBytes: z.number().nonnegative(),
  totalBytes: z.number().positive(),
})
export type DiskSample = z.infer<typeof DiskSampleSchema>
export const DiskInsightsResponseSchema = z.object({
  history: z.array(DiskSampleSchema),
  growth7dBytes: z.number().nullable(),
  daysTo90Percent: z.number().nonnegative().nullable(),
})
export type DiskInsightsResponse = z.infer<typeof DiskInsightsResponseSchema>

// Prune endpoints enqueue a system_jobs row and return its id; the caller
// re-fetches the usage breakdown once the job completes.
export const DiskPruneResultSchema = z.object({
  jobId: z.string(),
})
export type DiskPruneResult = z.infer<typeof DiskPruneResultSchema>

export const DiskJobResultSchema = z.union([
  z.object({ skipped: z.string() }),
  // gc.registry
  z.object({
    tagsDeleted: z.number().int().nonnegative(),
    // Null when it ran and could not be measured.
    bytesFreed: z.number().nonnegative().nullable(),
    blobReclaim: z.object({ status: z.string() }).passthrough().optional(),
  }),
  z.object({
    imagesDeleted: z.number().int().nonnegative(),
    spaceReclaimedBytes: z.number().nonnegative(),
  }),
  z.object({ output: z.string() }),
  z.object({
    stoppedContainersDeleted: z.number().int().nonnegative(),
    unusedImagesDeleted: z.number().int().nonnegative(),
    imagesSpaceReclaimedBytes: z.number().nonnegative(),
    builderCacheSpaceReclaimedBytes: z.number().nonnegative(),
    unusedNetworksDeleted: z.number().int().nonnegative(),
    localCacheDirsRemoved: z.number().int().nonnegative(),
    localCacheSpaceReclaimedBytes: z.number().nonnegative(),
    dedicatedBuildKitOutput: z.string(),
  }),
  z.object({
    activeBuildAppsSkipped: z.number().int().nonnegative(),
    docker: z.record(z.string(), z.unknown()),
    localCaches: z.record(z.string(), z.unknown()),
    dedicatedBuildKit: z.record(z.string(), z.unknown()),
    // Absent from the jobs of older versions.
    registry: z.record(z.string(), z.unknown()).optional(),
  }),
])
export type DiskJobResult = z.infer<typeof DiskJobResultSchema>

export const DiskJobStatusSchema = z.object({
  jobId: z.string(),
  kind: z.enum(["gc.images", "gc.buildcache", "gc.docker", "gc.registry"]),
  status: z.enum(["pending", "running", "succeeded", "failed", "cancelled"]),
  result: DiskJobResultSchema.nullable(),
  errorMessage: z.string().nullable(),
  queuedAt: z.string(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
})
export type DiskJobStatus = z.infer<typeof DiskJobStatusSchema>

export interface DiskShare {
  owner: StorageItem["owner"] | "system"
  bytes: number
  items: StorageItem[]
}

/**
 * Split the used disk so that the shares add up to it. The system share is what
 * remains: Linux, logs and what Ploydok does not manage. Null rather than a
 * wrong split when a part is not measured, or when the parts exceed the total.
 */
export function diskShares(
  storage: DiskUsageResponse["storage"]
): DiskShare[] | null {
  if (!storage) return null
  const shares: DiskShare[] = StorageItemSchema.shape.owner.options.map(
    (owner) => {
      const items = storage.items
        .filter((item) => item.owner === owner)
        .sort((a, b) => b.bytes - a.bytes)
      return {
        owner,
        bytes: items.reduce((total, item) => total + item.bytes, 0),
        items,
      }
    }
  )
  const known = shares.reduce((total, share) => total + share.bytes, 0)
  if (known > storage.usedBytes) return null
  shares.push({
    owner: "system",
    bytes: storage.usedBytes - known,
    items: [],
  })
  return shares.filter((share) => share.bytes > 0)
}
