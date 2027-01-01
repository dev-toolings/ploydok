// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Database restore orchestration.
 *
 * Flow:
 *  1. Load backup row + database row.
 *  2. Download dump from S3 or read from local filesystem.
 *  3. Stream bytes to agent RestoreDatabase RPC.
 *  4. Return RestoreResult.
 *
 * Security: the age private key is provided by the user at restore-time,
 * never stored server-side.
 */
import { nanoid } from "nanoid"
import { eq } from "drizzle-orm"
import { databases, backups, backup_configs } from "@ploydok/db"
import type { Db } from "@ploydok/db"
import { getSharedAgent } from "../debug/singletons"
import { isRemoteLocation } from "../storage/object-store"
import { openBackupArtifact, resolveBackupDestination } from "../backups/storage"
import { childLogger } from "../logger"
import type { RestoreChunk } from "@ploydok/agent-proto"
import { databaseKindSupportsBackup } from "./backup"

const log = childLogger("databases.restore")

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface RestoreOptions {
  backupId: string
  databaseId: string
  onProgress?: (progress: {
    phase: "preparing" | "transferring" | "applying"
    bytes: number
    totalBytes: number | null
  }) => void
  /** age private key (X25519 identity) — pasted by user, never stored. Empty = dump not encrypted. */
  ageIdentity?: string
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

export async function runRestore(db: Db, opts: RestoreOptions): Promise<{ ok: boolean; error?: string }> {
  const { backupId, databaseId, ageIdentity } = opts
  const restoreLog = log.child({ backupId })

  // 1. Load backup + database
  const backupRows = await db
    .select()
    .from(backups)
    .where(eq(backups.id, backupId))
    .limit(1)
  const backup = backupRows[0]
  if (!backup) throw new Error(`Backup not found: ${backupId}`)
  if (backup.database_id !== databaseId) {
    throw new Error(`Backup ${backupId} does not belong to database ${databaseId}`)
  }
  if (backup.status !== "succeeded") {
    throw new Error(`Cannot restore backup with status ${backup.status}`)
  }

  const dbRows = await db
    .select()
    .from(databases)
    .where(eq(databases.id, databaseId))
    .limit(1)
  const dbRow = dbRows[0]
  if (!dbRow) throw new Error(`Database not found: ${databaseId}`)
  if (!dbRow.container_id) throw new Error(`Database ${databaseId} has no container_id`)
  if (!databaseKindSupportsBackup(dbRow.kind)) {
    throw new Error(`Restore is not supported for database kind ${dbRow.kind}`)
  }

  restoreLog.info({ databaseId: dbRow.id, kind: dbRow.kind }, "restore started")
  const totalBytes = backup.size_bytes && backup.size_bytes > 0 ? backup.size_bytes : null
  opts.onProgress?.({ phase: "preparing", bytes: 0, totalBytes })

  // 2. Download backup stream
  let downloadReadable: import("node:stream").Readable

  let config: Awaited<ReturnType<typeof resolveBackupDestination>> | null = null
  if (isRemoteLocation(backup.location)) {
    const configRows = await db
      .select()
      .from(backup_configs)
      .where(eq(backup_configs.id, backup.config_id!))
      .limit(1)
    const rawConfig = configRows[0]
    if (!rawConfig) throw new Error(`Backup config not found for backup ${backupId}`)
    config = await resolveBackupDestination(db, rawConfig)
  }
  downloadReadable = await openBackupArtifact(db, backup.location, config)

  // 3. Build async iterable of RestoreChunks
  // ts-proto generates flat optional fields (no payload oneof wrapper)
  const headerChunk: RestoreChunk = {
    header: {
      containerId: dbRow.container_id,
      kind: dbRow.kind,
      ageIdentity: ageIdentity ?? "",
    },
  }

  async function* buildChunks(): AsyncIterable<RestoreChunk> {
    yield headerChunk
    let bytes = 0
    let lastReport = 0
    for await (const data of downloadReadable) {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as Uint8Array)
      yield { data: buf }
      bytes += buf.length
      const now = Date.now()
      if (now - lastReport >= 250) {
        opts.onProgress?.({ phase: "transferring", bytes, totalBytes })
        lastReport = now
      }
    }
    if (!bytes || (totalBytes !== null && bytes !== totalBytes))
      throw new Error("Incomplete restore stream")
    // EOF on the archive is not the database command's exit status.
    opts.onProgress?.({ phase: "applying", bytes, totalBytes })
  }

  // 4. Send to agent
  const agent = getSharedAgent()
  const result = await agent.restoreDatabase(buildChunks()).finally(() => {
    downloadReadable.destroy()
  })

  if (!result.ok) {
    restoreLog.warn("restore failed")
  } else {
    restoreLog.info("restore completed")
  }

  return { ok: result.ok, ...(result.error ? { error: result.error } : {}) }
}
