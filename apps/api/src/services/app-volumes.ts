// SPDX-License-Identifier: AGPL-3.0-only
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { status as GrpcStatus } from "@grpc/grpc-js"
import type { AppVolumeRow, Db } from "@ploydok/db"
import { listAppVolumes } from "@ploydok/db/queries"
import { toAgentError } from "../agent/errors"
import { getSharedAgent } from "../debug/singletons"
import { composeAppKindToken, composeSwarmPrefix } from "../worker/compose-swarm"

export const APP_VOLUMES_ROOT = "/var/lib/ploydok/app-volumes"

export interface RuntimeAppVolumeMount {
  id: string
  name: string
  mountPath: string
  hostPath: string
  sizeLimitBytes: number | null
  readOnly: boolean
}

export function appVolumesRootForApp(appId: string): string {
  return path.join(APP_VOLUMES_ROOT, appId)
}

export function appVolumeHostPath(appId: string, volumeId: string): string {
  return path.join(appVolumesRootForApp(appId), volumeId)
}

export function serializeAppVolume(row: AppVolumeRow) {
  return {
    id: row.id,
    name: row.name,
    mountPath: row.mount_path,
    hostPath: appVolumeHostPath(row.app_id, row.id),
    sizeLimitBytes: row.size_limit_bytes ?? null,
    createdAt:
      row.created_at instanceof Date
        ? row.created_at.toISOString()
        : String(row.created_at),
  }
}

export async function listRuntimeAppVolumeMounts(
  db: Db,
  appId: string,
  opts: { ensureDirectories?: boolean } = {}
): Promise<RuntimeAppVolumeMount[]> {
  const rows = await listAppVolumes(db, appId)
  const mounts = rows.map((row) => ({
    id: row.id,
    name: row.name,
    mountPath: row.mount_path,
    hostPath: appVolumeHostPath(appId, row.id),
    sizeLimitBytes: row.size_limit_bytes ?? null,
    readOnly: false,
  }))

  if (opts.ensureDirectories && mounts.length > 0) {
    await Promise.all(
      mounts.map((mount) =>
        mkdir(mount.hostPath, { recursive: true })
      )
    )
  }

  return mounts
}

export const VOLUME_AGENT_TOO_OLD =
  "The Ploydok agent is too old to erase volumes. Update the agent, then try again."

/** The volumes live on the Docker host. In production the API container does not
 * mount them, so erasing them from here would find nothing and look done. */
async function purgeOnHost(
  appId: string,
  target: { volumeId?: string; composeDirectory?: string }
): Promise<void> {
  try {
    await getSharedAgent().appPurge({
      appId,
      volumeId: target.volumeId ?? "",
      composeDirectory: target.composeDirectory ?? "",
    })
  } catch (err) {
    if (toAgentError(err).code === GrpcStatus.UNIMPLEMENTED)
      throw new Error(VOLUME_AGENT_TOO_OLD, { cause: err })
    throw err
  }
}

export async function purgeAppVolumeHostPath(
  appId: string,
  volumeId: string
): Promise<void> {
  await purgeOnHost(appId, { volumeId })
}

/** Volumes added in Ploydok and those declared in a Compose file. An app may
 * have used both, whatever its current build method. */
export async function purgeAppVolumeRoot(app: {
  id: string
  slug: string
}): Promise<void> {
  await purgeOnHost(app.id, {
    composeDirectory: composeSwarmPrefix(composeAppKindToken(app)),
  })
}
