// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Docker Registry HTTP API v2 client.
 *
 * Targets the local registry:2 instance at `PLOYDOK_REGISTRY_API_URL`.
 * Supports basic auth via `PLOYDOK_REGISTRY_USER` / `PLOYDOK_REGISTRY_PASS`.
 * Provides the disk-guard threshold check.
 */
import { env } from "../env";
import { status as GrpcStatus } from "@grpc/grpc-js";
import { AgentError } from "../agent/errors";
import { getSharedAgent } from "../debug/singletons";
import { StillRunningError } from "./build-cleanup-gate";

// ---------------------------------------------------------------------------
// Internal HTTP helpers
// ---------------------------------------------------------------------------

function basicAuthHeader(user: string, pass: string): string {
  return `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;
}

function registryBase(): string {
  const url = env.PLOYDOK_REGISTRY_API_URL;
  // Normalise: add http:// if no scheme present (default for local insecure registry).
  return url.startsWith("http") ? url : `http://${url}`;
}

function authHeaders(): Record<string, string> {
  const user = env.PLOYDOK_REGISTRY_USER;
  const pass = env.PLOYDOK_REGISTRY_PASS;
  if (user && pass) {
    return { Authorization: basicAuthHeader(user, pass) };
  }
  return {};
}

async function registryFetch(
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const url = `${registryBase()}/v2/${path}`;
  const res = await fetch(url, {
    ...init,
    headers: {
      Accept: "application/vnd.docker.distribution.manifest.v2+json",
      ...authHeaders(),
      ...(init.headers as Record<string, string> | undefined),
    },
  });
  return res;
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface RegistryManifest {
  /** OCI / Docker manifest digest (sha256:…). */
  digest: string;
  /** Media type of the manifest. */
  mediaType: string;
  /** Creation date parsed from the manifest config, if available. */
  createdAt?: Date;
  schemaVersion: number;
}

export interface TagList {
  name: string;
  tags: string[];
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * List all tags for the given repository.
 * Returns an empty array if the repository does not exist (404).
 */
export async function listTags(repo: string): Promise<string[]> {
  const tags: string[] = [];
  let query = "";
  const pages = new Set<string>();
  do {
    if (pages.has(query)) {
      throw new Error("registry listTags repeated pagination cursor");
    }
    pages.add(query);
    const res = await registryFetch(`${repo}/tags/list${query}`);
    if (res.status === 404) return [];
    if (!res.ok) {
      throw new Error(
        `registry listTags failed (${res.status}): ${await res.text()}`,
      );
    }
    const body = (await res.json()) as TagList;
    tags.push(...(body.tags ?? []));
    const next = res.headers.get("Link")?.match(/<([^>]+)>;\s*rel="?next"?/);
    query = next?.[1] ? new URL(next[1], registryBase()).search : "";
  } while (query);
  return [...new Set(tags)];
}

/**
 * Fetch the manifest for a specific repo:tag.
 * Returns null if the tag does not exist (404).
 */
export async function getManifest(
  repo: string,
  tag: string,
): Promise<RegistryManifest | null> {
  const res = await registryFetch(`${repo}/manifests/${tag}`, {
    headers: {
      Accept: [
        "application/vnd.docker.distribution.manifest.v2+json",
        "application/vnd.oci.image.manifest.v1+json",
        "application/vnd.oci.image.index.v1+json",
        "application/vnd.docker.distribution.manifest.list.v2+json",
      ].join(", "),
    },
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new Error(
      `registry getManifest failed (${res.status}): ${await res.text()}`,
    );
  }

  const digest = res.headers.get("Docker-Content-Digest") ?? "sha256:unknown";
  const body = (await res.json()) as {
    schemaVersion: number;
    mediaType?: string;
    config?: { digest: string; mediaType: string };
  };

  // Try to get creation date from the config blob.
  let createdAt: Date | undefined;
  if (body.config?.digest) {
    try {
      const cfgRes = await registryFetch(
        `${repo}/blobs/${body.config.digest}`,
        { headers: { Accept: body.config.mediaType } },
      );
      if (cfgRes.ok) {
        const cfg = (await cfgRes.json()) as { created?: string };
        if (cfg.created) createdAt = new Date(cfg.created);
      }
    } catch {
      // Non-fatal: creation date is only used for GC ordering.
    }
  }

  const manifest: RegistryManifest = {
    digest,
    mediaType:
      body.mediaType ?? "application/vnd.docker.distribution.manifest.v2+json",
    schemaVersion: body.schemaVersion,
  };
  if (createdAt !== undefined) manifest.createdAt = createdAt;
  return manifest;
}

/**
 * Delete a manifest by its digest (sha256:…).
 * Requires `storage.delete.enabled: true` in the registry config.
 * No-ops silently if the digest does not exist (404).
 */
export async function deleteDigest(
  repo: string,
  digest: string,
): Promise<void> {
  const res = await registryFetch(`${repo}/manifests/${digest}`, {
    method: "DELETE",
  });
  if (res.status === 404 || res.status === 202 || res.ok) return;
  throw new Error(
    `registry deleteDigest failed (${res.status}): ${await res.text()}`,
  );
}

/** Delete every tagged manifest, including rollback targets, without blob GC. */
export async function deleteRepository(repo: string): Promise<{
  tagsDeleted: number;
  errors: string[];
}> {
  const tags = await listTags(repo);
  const errors: string[] = [];
  const digests = new Map<string, number>();
  // Resolve before deleting: several tags can point to the same manifest.
  for (const tag of tags) {
    try {
      const manifest = await getManifest(repo, tag);
      if (!manifest) continue;
      if (!/^sha256:[a-f0-9]{64}$/.test(manifest.digest)) {
        throw new Error("missing or invalid Docker-Content-Digest");
      }
      digests.set(manifest.digest, (digests.get(manifest.digest) ?? 0) + 1);
    } catch (error) {
      errors.push(`${repo}:${tag}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  let tagsDeleted = 0;
  for (const [digest, count] of digests) {
    try {
      await deleteDigest(repo, digest);
      tagsDeleted += count;
    } catch (error) {
      errors.push(`${repo}@${digest}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { tagsDeleted, errors };
}

/**
 * Re-tag an existing manifest: copies the manifest from `srcTag` to `dstTag`
 * within the same repository using the Registry HTTP API v2.
 * No-op if srcTag does not exist.
 */
export async function tagManifest(
  repo: string,
  srcTag: string,
  dstTag: string,
): Promise<void> {
  const acceptHeader = [
    "application/vnd.docker.distribution.manifest.v2+json",
    "application/vnd.oci.image.manifest.v1+json",
  ].join(", ")

  const getRes = await registryFetch(`${repo}/manifests/${srcTag}`, {
    headers: { Accept: acceptHeader },
  })
  if (getRes.status === 404) return
  if (!getRes.ok) {
    throw new Error(`registry tagManifest GET failed (${getRes.status}): ${await getRes.text()}`)
  }

  const rawBody = await getRes.text()
  const contentType = getRes.headers.get("Content-Type") ?? "application/vnd.docker.distribution.manifest.v2+json"

  const putRes = await registryFetch(`${repo}/manifests/${dstTag}`, {
    method: "PUT",
    headers: { "Content-Type": contentType, ...authHeaders() },
    body: rawBody,
  })
  if (!putRes.ok) {
    throw new Error(`registry tagManifest PUT failed (${putRes.status}): ${await putRes.text()}`)
  }
}

// ---------------------------------------------------------------------------
// Disk usage
// ---------------------------------------------------------------------------

/**
 * Size and use of the host disk, which holds the registry, the images, the
 * build cache and the volumes.
 *
 * The agent measures it: the API container does not mount the registry volume.
 * Throws when there is no measurement. An unknown disk is not an empty one.
 */
export async function hostDisk(): Promise<{ usedBytes: number; totalBytes: number }> {
  const stats = await getSharedAgent().hostStats({}, 5_000);
  if (stats.diskTotalBytes <= 0 || stats.error.includes("disk:")) {
    throw new Error(`host disk usage unavailable: ${stats.error || "no disk size"}`);
  }
  return { usedBytes: stats.diskUsedBytes, totalBytes: stats.diskTotalBytes };
}

export async function diskUsagePct(): Promise<number> {
  const { usedBytes, totalBytes } = await hostDisk();
  return Math.round((usedBytes / totalBytes) * 100);
}

/** The disk is measured and too full, unlike a failed measurement. */
export class DiskFullError extends Error {
  constructor(
    readonly usedPct: number,
    message: string,
  ) {
    super(message);
    this.name = "DiskFullError";
  }
}

/**
 * Throw if disk usage exceeds `thresholdPct` (default 80%). Call this before
 * starting a new build to prevent filling the disk. Nothing is freed here: the
 * deployment holds the gate a cleanup needs (see `relieveDiskPressure`).
 */
export async function diskGuard(thresholdPct = 80): Promise<void> {
  const pct = await diskUsagePct();
  if (pct < thresholdPct) return;
  throw new DiskFullError(
    pct,
    `Host disk usage is at ${pct}%, above threshold (${thresholdPct}%). ` +
      `Run GC or free disk space before starting a new build.`,
  );
}

// ---------------------------------------------------------------------------
// Blob garbage collection (binary call)
// ---------------------------------------------------------------------------

const REGISTRY_CONTAINER_CONFIG =
  process.env.PLOYDOK_REGISTRY_CONFIG ?? "/etc/docker/registry/config.yml";

const LOST_CALL_CODES: number[] = [
  GrpcStatus.UNAVAILABLE,
  GrpcStatus.DEADLINE_EXCEEDED,
  GrpcStatus.CANCELLED,
  GrpcStatus.UNKNOWN,
];

/** The agent stops a collection after 290 seconds, even without its caller. */
export const COLLECTION_MAX_MS = 5 * 60_000;

export type RegistryCollection =
  | {
      status: "succeeded";
      /** Null when the agent is too old to measure it. */
      freedBytes: number | null;
      output: string;
    }
  | { status: "skipped"; reason: string };

/**
 * Reclaim disk space occupied by orphan blobs in the registry. The HTTP
 * `DELETE /manifests/<digest>` only removes the manifest reference: the
 * underlying blobs stay on disk until the registry binary is invoked with
 * `garbage-collect`.
 *
 * A push during the collection can lose blobs, so the caller must hold the
 * writer side of the build/cleanup gate. The agent excludes the installer.
 */
export async function runtimeGarbageCollect(): Promise<RegistryCollection> {
  try {
    const result = await getSharedAgent().registryGarbageCollect(
      { configPath: REGISTRY_CONTAINER_CONFIG },
      COLLECTION_MAX_MS,
    );
    return {
      status: "succeeded",
      freedBytes: result.freedBytes ?? null,
      output: result.output,
    };
  } catch (err) {
    if (!(err instanceof AgentError)) throw err;
    // A platform upgrade is publishing its images: the next run collects.
    const upgrading = err.code === GrpcStatus.ABORTED;
    // A workstation can run without a registry. A server cannot.
    const absent = err.code === GrpcStatus.NOT_FOUND && env.NODE_ENV !== "prod";
    if (upgrading || absent)
      return { status: "skipped", reason: err.message };
    // The agent finishes a collection that lost its caller.
    if (LOST_CALL_CODES.includes(err.code)) throw new StillRunningError(err);
    throw err;
  }
}
