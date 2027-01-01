// SPDX-License-Identifier: AGPL-3.0-only
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { gzipSync, gunzipSync } from "node:zlib"
import { Hono, type Context } from "hono"
import { and, eq, sql } from "drizzle-orm"
import { nanoid } from "nanoid"
import {
  secrets,
  storage_destinations,
  backup_configs,
  volume_backup_configs,
} from "@ploydok/db"
import type { Db } from "@ploydok/db"
import {
  buildStorageProviderEndpoint,
  ConnectedR2DestinationSchema,
  CreateStorageDestinationSchema,
  detectStorageProvider,
  parseR2Endpoint,
  STORAGE_PROVIDERS,
  storageCredentialsMatchKind,
  StorageProviderIdSchema,
  UpdateStorageDestinationSchema,
  type StorageCredentialsInput,
} from "@ploydok/shared"
import type { AuthUser } from "../auth/middleware"
import { requireRole } from "../auth/require-role"
import { requireScope } from "../auth/require-scope"
import { CloudflareError, type CloudflareFetch } from "../cloudflare/client"
import { accountClient, cloudflareInput } from "../cloudflare/connection"
import {
  ensureR2Bucket,
  issueR2Key,
  revokeR2Key,
  revokeR2Keys,
  waitForR2Key,
  type IssuedR2Key,
} from "../cloudflare/r2"
import {
  destinationSecretId,
  readR2Keys,
  type R2KeyRef,
} from "../cloudflare/r2-keys"
import { env } from "../env"
import { encryptField } from "../github/app-credentials"
import { childLogger } from "../logger"
import {
  localDestinationDir,
  parseDestinationCredentials,
} from "../backups/storage"
import {
  classifyStorageError,
  openObjectStore,
  storageErrorDetails,
  type StorageFailureReason,
} from "../storage/object-store"

import { cloudflareErrorResponse } from "./cloudflare"

const log = childLogger("storage-destinations")

type AppEnv = {
  Variables: {
    user?: AuthUser
    org_id?: string
    membership_role?: "owner" | "admin" | "member"
  }
}

function getOrgId(c: {
  get: (key: string) => unknown
  req?: { param: (key: string) => string | undefined }
}): string {
  return (c.get("org_id") as string | undefined) ?? c.req?.param("orgSlug") ?? ""
}

function destinationSummary(
  row: typeof storage_destinations.$inferSelect,
  usageCount: number
) {
  return {
    id: row.id,
    orgId: row.org_id,
    name: row.name,
    kind: row.kind,
    provider: destinationProvider(row),
    endpoint: row.s3_endpoint,
    bucket: row.s3_bucket,
    region: row.s3_region,
    localPath:
      row.kind === "local"
        ? localDestinationDir(row.org_id, row.local_folder ?? row.id)
        : null,
    credentialsConfigured: Boolean(row.credentials_secret_id),
    usageCount,
    lastTestAt: row.last_test_at?.toISOString() ?? null,
    lastTestStatus: row.last_test_status,
    lastTestError: row.last_test_error,
    restoreCheckedAt: row.restore_checked_at?.toISOString() ?? null,
    restoreCheckStatus: row.restore_check_status,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  }
}

function destinationProvider(row: typeof storage_destinations.$inferSelect) {
  const stored = StorageProviderIdSchema.safeParse(row.provider)
  return stored.success && STORAGE_PROVIDERS[stored.data].kind === row.kind
    ? stored.data
    : detectStorageProvider(row.kind, row.s3_endpoint)
}

async function usageCount(db: Db, destinationId: string): Promise<number> {
  const rows = await db
    .select({
      count: sql<number>`(
        (SELECT count(*) FROM backup_configs WHERE destination_id = ${destinationId}) +
        (SELECT count(*) FROM volume_backup_configs WHERE destination_id = ${destinationId})
      )`,
    })
    .from(storage_destinations)
    .where(eq(storage_destinations.id, destinationId))
    .limit(1)
  return Number(rows[0]?.count ?? 0)
}

async function usageCountsByDestination(
  db: Db,
  orgId: string
): Promise<Map<string, number>> {
  const rows = await db
    .select({
      destinationId: storage_destinations.id,
      usageCount: sql<number>`
        count(distinct ${backup_configs.id}) +
        count(distinct ${volume_backup_configs.id})
      `,
    })
    .from(storage_destinations)
    .leftJoin(
      backup_configs,
      eq(backup_configs.destination_id, storage_destinations.id)
    )
    .leftJoin(
      volume_backup_configs,
      eq(volume_backup_configs.destination_id, storage_destinations.id)
    )
    .where(eq(storage_destinations.org_id, orgId))
    .groupBy(storage_destinations.id)

  return new Map(
    rows.map((row) => [row.destinationId, Number(row.usageCount ?? 0)])
  )
}
async function createCredentialsSecret(
  db: Pick<Db, "insert">,
  orgId: string,
  destinationId: string,
  credentials: (StorageCredentialsInput | IssuedR2Key) & {
    pendingRevocations?: R2KeyRef[]
  }
): Promise<string> {
  const encrypted = await encryptField(JSON.stringify(credentials))
  const secretId = destinationSecretId(destinationId)
  await db
    .insert(secrets)
    .values({
    id: secretId,
    app_id: null,
    project_id: orgId,
    scope: "shared",
    phase: "runtime",
    key: `storage-destination:${destinationId}`,
    value_ciphertext: encrypted.enc,
    nonce: encrypted.nonce,
    linked_database_id: null,
    created_at: new Date(),
    })
    .onConflictDoUpdate({
      target: secrets.id,
      set: {
        value_ciphertext: encrypted.enc,
        nonce: encrypted.nonce,
        project_id: orgId,
        app_id: null,
        linked_database_id: null,
        scope: "shared",
        phase: "runtime",
        key: `storage-destination:${destinationId}`,
      },
    })
  return secretId
}

function isUsedFieldChanged(
  existing: typeof storage_destinations.$inferSelect,
  update: {
    endpoint?: string | null | undefined
    bucket?: string | null | undefined
    region?: string | null | undefined
  }
): boolean {
  return (
    (update.endpoint !== undefined && update.endpoint !== existing.s3_endpoint) ||
    (update.bucket !== undefined && update.bucket !== existing.s3_bucket) ||
    (update.region !== undefined && update.region !== existing.s3_region)
  )
}

function isUniqueViolation(err: unknown): boolean {
  const cause = (err as { cause?: unknown } | null)?.cause
  return [err, cause].some(
    (value) =>
      typeof value === "object" &&
      value !== null &&
      (value as { code?: unknown }).code === "23505"
  )
}

function localFolderTaken(c: Context<AppEnv>) {
  return c.json(
    {
      error: {
        code: "LOCAL_FOLDER_TAKEN",
        message: "Another local destination already uses this folder",
      },
    },
    409
  )
}

function destinationSnapshotWhere(
  destinationId: string,
  orgId: string,
  updatedAt: Date
) {
  return and(
    eq(storage_destinations.id, destinationId),
    eq(storage_destinations.org_id, orgId),
    sql`date_trunc('milliseconds', ${storage_destinations.updated_at}) = ${updatedAt.toISOString()}::timestamptz`
  )
}

export function createStorageDestinationsRouter(
  db: Db,
  options: {
    fetchFn?: CloudflareFetch
    waitForKey?: typeof waitForR2Key
  } = {}
): Hono<AppEnv> {
  const { fetchFn, waitForKey = waitForR2Key } = options
  const router = new Hono<AppEnv>()
  const read = [requireScope("storage:read"), requireRole(db, ["owner", "admin", "member"])] as const
  const write = [requireScope("storage:write"), requireRole(db, ["owner", "admin"])] as const

  router.get("/:orgSlug/storage-destinations", ...read, async (c) => {
    const orgId = getOrgId(c)
    const rows = await db
      .select()
      .from(storage_destinations)
      .where(eq(storage_destinations.org_id, orgId))
      .orderBy(storage_destinations.name)
    const usageCounts = await usageCountsByDestination(db, orgId)
    const summaries = rows.map((destination) =>
      destinationSummary(destination, usageCounts.get(destination.id) ?? 0)
    )
    return c.json({
      destinations: summaries,
      localRoot: path.resolve(env.PLOYDOK_LOCAL_STORAGE_DIR, orgId),
    })
  })

  router.post("/:orgSlug/storage-destinations", ...write, async (c) => {
    const orgId = getOrgId(c)
    const body = await c.req.json().catch(() => null)
    const parsed = CreateStorageDestinationSchema.safeParse(body)
    if (!parsed.success) {
      return c.json(
        { error: { code: "VALIDATION_ERROR", message: parsed.error.message } },
        400
      )
    }

    const input = parsed.data
    const remote = input.kind !== "local"
    const id = nanoid()
    const destination = {
      id,
      org_id: orgId,
      name: input.name,
      kind: input.kind,
      provider: input.provider ?? null,
      s3_endpoint: remote ? input.endpoint ?? null : null,
      s3_bucket: remote ? input.bucket ?? null : null,
      s3_region: input.kind === "s3" ? input.region ?? null : null,
      local_folder: remote ? null : input.localFolder ?? id,
      credentials_secret_id: null as string | null,
      last_test_at: null,
      last_test_status: null,
      last_test_error: null,
      restore_checked_at: null,
      restore_check_status: null,
      created_at: new Date(),
      updated_at: new Date(),
    }
    if (destination.local_folder) {
      const taken = await db
        .select({ id: storage_destinations.id })
        .from(storage_destinations)
        .where(
          and(
            eq(storage_destinations.org_id, orgId),
            eq(storage_destinations.local_folder, destination.local_folder)
          )
        )
        .limit(1)
      if (taken[0]) return localFolderTaken(c)
    }
    try {
      await db.transaction(async (tx) => {
        if (remote) {
          destination.credentials_secret_id = await createCredentialsSecret(
            tx,
            orgId,
            id,
            input.credentials!
          )
        }
        await tx.insert(storage_destinations).values(destination)
      })
    } catch (err) {
      // Two creations racing for the same folder: the unique index decides.
      if (isUniqueViolation(err)) return localFolderTaken(c)
      throw err
    }
    return c.json({ destination: destinationSummary(destination, 0) }, 201)
  })

  // Creates the bucket if asked, then a key for this bucket only. The key goes
  // from Cloudflare to the encrypted secret: the browser never sees it.
  router.post(
    "/:orgSlug/storage-destinations/cloudflare-r2",
    requireScope("admin:*"),
    requireRole(db, ["owner", "admin"]),
    async (c) => {
      const orgId = getOrgId(c)
      try {
        const input = cloudflareInput(
          ConnectedR2DestinationSchema,
          await c.req.json().catch(() => null)
        )
        const { accountId, jurisdiction, bucket } = input
        const endpoint = buildStorageProviderEndpoint("cloudflare-r2", {
          account: accountId,
          jurisdiction,
        })!
        // The form sends the same id again when an answer got lost.
        const { id } = input
        const existing = async () => {
          const [row] = await db
            .select()
            .from(storage_destinations)
            .where(
              and(
                eq(storage_destinations.id, id),
                eq(storage_destinations.org_id, orgId)
              )
            )
            .limit(1)
          if (!row) return null
          if (row.s3_endpoint !== endpoint || row.s3_bucket !== bucket)
            throw new CloudflareError("CF_CONFLICT", 409)
          return c.json({
            destination: destinationSummary(row, await usageCount(db, id)),
          })
        }
        const done = await existing()
        if (done) return done
        const { client } = await accountClient(db, orgId, accountId, fetchFn)
        if (input.createBucket)
          await ensureR2Bucket(client, accountId, jurisdiction, bucket)
        const key = await issueR2Key(client, accountId, jurisdiction, bucket)
        const created = await db
          .transaction(async (tx) => {
            const secretId = await createCredentialsSecret(tx, orgId, id, key)
            const [row] = await tx
              .insert(storage_destinations)
              .values({
                id,
                org_id: orgId,
                name: input.name,
                kind: "s3",
                provider: "cloudflare-r2",
                s3_endpoint: endpoint,
                s3_bucket: bucket,
                s3_region: "auto",
                credentials_secret_id: secretId,
              })
              .returning()
            return row!
          })
          .catch(async (error: unknown) => {
            // Never leave a live key behind that nobody can see or revoke here.
            await revokeR2Key(client, key).catch(() => undefined)
            // Two attempts at once: the first one wins.
            if (isUniqueViolation(error)) return null
            throw error
          })
        if (!created) {
          const winner = await existing()
          if (winner) return winner
          throw new CloudflareError("CF_CONFLICT", 409)
        }
        await waitForKey({
          kind: "s3",
          endpoint,
          bucket,
          region: "auto",
          credentials: key,
        })
        return c.json({ destination: destinationSummary(created, 0) }, 201)
      } catch (error) {
        if (error instanceof CloudflareError)
          return cloudflareErrorResponse(error, c)
        throw error
      }
    }
  )

  router.patch("/:orgSlug/storage-destinations/:id", ...write, async (c) => {
    const orgId = getOrgId(c)
    const destinationId = c.req.param("id")!
    const rows = await db
      .select()
      .from(storage_destinations)
      .where(
        and(
          eq(storage_destinations.id, destinationId),
          eq(storage_destinations.org_id, orgId)
        )
      )
      .limit(1)
    const existing = rows[0]
    if (!existing) {
      return c.json(
        { error: { code: "NOT_FOUND", message: "Storage destination not found" } },
        404
      )
    }

    const body = await c.req.json().catch(() => null)
    const parsed = UpdateStorageDestinationSchema.safeParse(body)
    if (!parsed.success) {
      return c.json(
        { error: { code: "VALIDATION_ERROR", message: parsed.error.message } },
        400
      )
    }
    const input = parsed.data
    const invalid = (message: string) =>
      c.json({ error: { code: "VALIDATION_ERROR", message } }, 400)
    if (input.credentials && existing.kind === "local") {
      return invalid("Local destinations do not accept credentials")
    }
    if (
      input.credentials &&
      !storageCredentialsMatchKind(existing.kind, input.credentials)
    ) {
      return invalid("Credentials do not match the destination type")
    }
    if (input.provider && STORAGE_PROVIDERS[input.provider].kind !== existing.kind) {
      return invalid("Provider does not match the destination type")
    }
    if (input.credentials === null && existing.kind !== "local") {
      return invalid("Credentials cannot be cleared on a remote destination")
    }
    if (input.bucket === null && existing.kind !== "local") {
      return invalid("Bucket cannot be cleared on a remote destination")
    }
    const updateResult = await db.transaction(async (tx) => {
      const lockedRows = await tx
        .select()
        .from(storage_destinations)
        .where(
          and(
            eq(storage_destinations.id, destinationId),
            eq(storage_destinations.org_id, orgId)
          )
        )
        .for("update")
        .limit(1)
      const locked = lockedRows[0]
      if (!locked) return { kind: "not_found" as const }

      const references = await tx.execute<{ count: string | number }>(sql`
        SELECT (
          (SELECT count(*) FROM backup_configs WHERE destination_id = ${destinationId}) +
          (SELECT count(*) FROM volume_backup_configs WHERE destination_id = ${destinationId})
        ) AS count
      `)
      const count = Number(Array.from(references)[0]?.count ?? 0)
      if (count > 0 && isUsedFieldChanged(locked, input)) {
        return { kind: "in_use" as const }
      }

      const newCredentials = input.credentials ?? null
      const keys = await readR2Keys(tx, destinationId)
      if (keys.current && !newCredentials && isUsedFieldChanged(locked, input))
        return { kind: "key_bound" as const }

      let credentialsSecretId = locked.credentials_secret_id
      let pendingRevocations: R2KeyRef[] = []
      if (newCredentials) {
        pendingRevocations = await revokeR2Keys(db, orgId, keys.all, fetchFn)
        credentialsSecretId = await createCredentialsSecret(
          tx,
          orgId,
          destinationId,
          {
            ...newCredentials,
            ...(pendingRevocations.length ? { pendingRevocations } : {}),
          }
        )
      }
      const destinationChanged =
        input.endpoint !== undefined ||
        input.bucket !== undefined ||
        input.region !== undefined ||
        input.credentials !== undefined
      const rows = await tx
        .update(storage_destinations)
        .set({
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.provider !== undefined ? { provider: input.provider } : {}),
          ...(input.endpoint !== undefined ? { s3_endpoint: input.endpoint } : {}),
          ...(input.bucket !== undefined ? { s3_bucket: input.bucket } : {}),
          ...(input.region !== undefined ? { s3_region: input.region } : {}),
          ...(input.credentials !== undefined
            ? { credentials_secret_id: credentialsSecretId }
            : {}),
          ...(destinationChanged
            ? {
                last_test_at: null,
                last_test_status: null,
                last_test_error: null,
                restore_checked_at: null,
                restore_check_status: null,
              }
            : {}),
          updated_at: new Date(),
        })
        .where(
          and(
            eq(storage_destinations.id, destinationId),
            eq(storage_destinations.org_id, orgId)
          )
        )
        .returning()
      return {
        kind: "updated" as const,
        rows,
        count,
        warning: pendingRevocations.length
          ? "CF_R2_KEY"
          : newCredentials && keys.unreadable && parseR2Endpoint(locked.s3_endpoint)
            ? "CF_R2_KEY_UNKNOWN"
            : null,
      }
    })
    if (updateResult.kind === "not_found") {
      return c.json(
        { error: { code: "NOT_FOUND", message: "Storage destination not found" } },
        404
      )
    }
    if (updateResult.kind === "key_bound") {
      return c.json(
        {
          error: {
            code: "R2_KEY_BOUND",
            message: "The key of this destination only works for its bucket",
          },
        },
        409
      )
    }
    if (updateResult.kind === "in_use") {
      return c.json(
        {
          error: {
            code: "DESTINATION_IN_USE",
            message: "Endpoint, bucket, or region cannot change while backups use this destination",
          },
        },
        409
      )
    }
    const updated = updateResult.rows[0]
    if (!updated) {
      return c.json(
        { error: { code: "NOT_FOUND", message: "Storage destination not found" } },
        404
      )
    }
    return c.json({
      destination: destinationSummary(updated, updateResult.count),
      ...(updateResult.warning ? { warning: updateResult.warning } : {}),
    })
  })

  router.delete("/:orgSlug/storage-destinations/:id", ...write, async (c) => {
    const orgId = getOrgId(c)
    const destinationId = c.req.param("id")!
    // The owner accepts to revoke the key at Cloudflare without us.
    const force = c.req.query("force") === "true"
    try {
      const deleted = await db.transaction(async (tx) => {
        const locked = await tx
          .select()
          .from(storage_destinations)
          .where(
            and(
              eq(storage_destinations.id, destinationId),
              eq(storage_destinations.org_id, orgId)
            )
          )
          .for("update")
          .limit(1)
        if (!locked[0]) return { found: false, inUse: false, keyLeft: false }
        const references = await tx.execute<{ count: string | number }>(sql`
          SELECT (
            (SELECT count(*) FROM backup_configs WHERE destination_id = ${destinationId}) +
            (SELECT count(*) FROM volume_backup_configs WHERE destination_id = ${destinationId})
          ) AS count
        `)
        if (Number(Array.from(references)[0]?.count ?? 0) > 0) {
          return { found: true, inUse: true, keyLeft: false }
        }
        // Before the delete: it forgets where the key is, a retry could not
        // revoke it any more.
        const [shared] = await tx.execute(sql`
          SELECT 1 FROM backup_configs
            WHERE s3_credentials_secret_id = ${destinationSecretId(destinationId)}
          UNION ALL
          SELECT 1 FROM volume_backup_configs
            WHERE s3_credentials_secret_id = ${destinationSecretId(destinationId)}
          LIMIT 1
        `)
        // A backup that uses the secret directly keeps it, and needs its key.
        if (!force && !shared) {
          const keys = await readR2Keys(tx, destinationId)
          const unknown =
            keys.unreadable && !!parseR2Endpoint(locked[0].s3_endpoint)
          if (
            unknown ||
            (await revokeR2Keys(db, orgId, keys.all, fetchFn)).length
          )
            return { found: true, inUse: false, keyLeft: true }
        }
        await tx
          .delete(storage_destinations)
          .where(
            and(
              eq(storage_destinations.id, destinationId),
              eq(storage_destinations.org_id, orgId)
            )
          )
        const ownSecretId = destinationSecretId(destinationId)
        await tx.execute(sql`
          DELETE FROM secrets
          WHERE id = ${ownSecretId}
            AND NOT EXISTS (
              SELECT 1 FROM storage_destinations WHERE credentials_secret_id = ${ownSecretId}
            )
            AND NOT EXISTS (
              SELECT 1 FROM backup_configs WHERE s3_credentials_secret_id = ${ownSecretId}
            )
            AND NOT EXISTS (
              SELECT 1 FROM volume_backup_configs WHERE s3_credentials_secret_id = ${ownSecretId}
            )
        `)
        return { found: true, inUse: false, keyLeft: false }
      })
      if (!deleted.found) {
        return c.json(
          { error: { code: "NOT_FOUND", message: "Storage destination not found" } },
          404
        )
      }
      if (deleted.inUse) {
        return c.json(
          {
            error: {
              code: "DESTINATION_IN_USE",
              message: "Storage destination is used by one or more backup configs",
            },
          },
          409
        )
      }
      if (deleted.keyLeft) {
        return c.json(
          {
            error: {
              code: "CF_R2_KEY",
              message: "Cloudflare did not confirm that the key was revoked",
            },
          },
          409
        )
      }
      return c.json({ ok: true })
    } catch (error) {
      if ((error as { code?: string }).code === "23503") {
        return c.json(
          {
            error: {
              code: "DESTINATION_IN_USE",
              message: "Storage destination is used by one or more backup configs",
            },
          },
          409
        )
      }
      throw error
    }
  })

  router.post("/:orgSlug/storage-destinations/:id/test", ...write, async (c) => {
    const orgId = getOrgId(c)
    const destinationId = c.req.param("id")!
    const rows = await db
      .select()
      .from(storage_destinations)
      .where(
        and(
          eq(storage_destinations.id, destinationId),
          eq(storage_destinations.org_id, orgId)
        )
      )
      .limit(1)
    const destination = rows[0]
    if (!destination) {
      return c.json(
        { error: { code: "NOT_FOUND", message: "Storage destination not found" } },
        404
      )
    }

    const body = (await c.req.json().catch(() => null)) as {
      createBucket?: unknown
      restoreCheck?: unknown
    } | null
    const restoreCheck = body?.restoreCheck === true
    if (
      restoreCheck &&
      (body?.createBucket || destinationProvider(destination) !== "cloudflare-r2")
    ) {
      return c.json(
        {
          error: {
            code: "VALIDATION_ERROR",
            message: "Expected an existing R2 bucket",
          },
        },
        400
      )
    }
    const createBucket = body?.createBucket === true
    let bucketCreated = false

    const testedAt = new Date()
    try {
      if (destination.kind !== "local") {
        if (!destination.s3_bucket || !destination.credentials_secret_id) {
          throw new Error("incomplete destination")
        }
        const secretRows = await db
          .select()
          .from(secrets)
          .where(eq(secrets.id, destination.credentials_secret_id))
          .limit(1)
        const secret = secretRows[0]
        if (!secret) throw new Error("missing destination credentials")
        const { decryptSecret } = await import("../secrets/crypto")
        const plaintext = await decryptSecret(
          secret.value_ciphertext as Buffer,
          secret.nonce as Buffer
        )
        const store = await openObjectStore({
          kind: destination.kind,
          endpoint: destination.s3_endpoint,
          bucket: destination.s3_bucket,
          region: destination.s3_region,
          credentials: parseDestinationCredentials(destination.kind, plaintext),
        })
        const key = `.ploydok/destination-tests/${destination.id}/${nanoid()}.txt`
        const marker = `ploydok-storage-test:${destination.id}:${nanoid()}`
        // A recovery drill uses only generated rows. Keep both the download
        // and decompressed data bounded by the known size of the original.
        const original = restoreCheck
          ? JSON.stringify(Array.from({ length: 256 }, (_, i) => ({ i, marker })))
          : marker
        const payload = restoreCheck
          ? gzipSync(original).toString("base64")
          : original
        try {
          if (createBucket) {
            bucketCreated =
              (await store.ensureBucket(AbortSignal.timeout(15_000))) === "created"
          }
          // Mark this before PUT so a provider that writes then times out still
          // gets a best-effort delete in the cleanup path.
          let witnessCreated = true
          let operationError: unknown
          try {
            await store.put(key, payload, AbortSignal.timeout(10_000))
            const stream = await store.download(key, AbortSignal.timeout(10_000))
            const chunks: Buffer[] = []
            let size = 0
            const bodyTimeout = setTimeout(() => {
              stream.destroy(new Error("destination witness read timed out"))
            }, 10_000)
            try {
              for await (const chunk of stream) {
                const bytes = Buffer.from(chunk)
                size += bytes.length
                if (size > Buffer.byteLength(payload)) {
                  stream.destroy()
                  throw new Error("destination witness exceeded size limit")
                }
                chunks.push(bytes)
              }
            } finally {
              clearTimeout(bodyTimeout)
            }
            const received = Buffer.concat(chunks).toString("utf8")
            const restored = restoreCheck
              ? gunzipSync(Buffer.from(received, "base64"), {
                  maxOutputLength: Buffer.byteLength(original),
                }).toString("utf8")
              : received
            if (received !== payload || restored !== original) {
              throw new Error("destination witness mismatch")
            }
          } catch (error) {
            operationError = error
          }
          if (witnessCreated) {
            try {
              await store.delete(key, AbortSignal.timeout(10_000))
              witnessCreated = false
            } catch (error) {
              operationError ??= error
            }
          }
          if (operationError) {
            throw operationError
          }
        } finally {
          store.close()
        }
      } else {
        // Same witness key as a remote destination, inside its own folder.
        const root = path.join(
          localDestinationDir(orgId, destination.local_folder ?? destination.id),
          ".ploydok",
          "destination-tests"
        )
        const witness = path.join(root, `${nanoid()}.txt`)
        const marker = `ploydok-storage-test:${destination.id}:${nanoid()}`
        await mkdir(root, { recursive: true })
        try {
          await writeFile(witness, marker, { encoding: "utf8", flag: "wx" })
          const value = await readFile(witness, "utf8")
          if (value !== marker) throw new Error("destination witness mismatch")
        } finally {
          await rm(witness, { force: true })
        }
      }
      const updatedRows = await db
        .update(storage_destinations)
        .set({
          last_test_at: testedAt,
          ...(restoreCheck
            ? {
                restore_checked_at: testedAt,
                restore_check_status: "success" as const,
              }
            : {}),
          last_test_status: "success",
          last_test_error: null,
          updated_at: new Date(),
        })
        .where(
          destinationSnapshotWhere(destinationId, orgId, destination.updated_at)
        )
        .returning()
      if (!updatedRows[0]) {
        return c.json(
          {
            error: {
              code: "DESTINATION_CHANGED",
              message: "Storage destination changed while it was being tested",
            },
          },
          409
        )
      }
      return c.json({
        ok: true,
        bucketCreated,
        restoreCheck,
        testedAt: testedAt.toISOString(),
        destination: destinationSummary(updatedRows[0] ?? destination, await usageCount(db, destinationId)),
      })
    } catch (error) {
      // Only the classified reason is stored and returned: provider messages
      // can echo endpoints or key identifiers.
      const reason: StorageFailureReason = classifyStorageError(error)
      log.warn(
        { destinationId, reason, ...storageErrorDetails(error) },
        "storage destination test failed"
      )
      const failedRows = await db
        .update(storage_destinations)
        .set({
          last_test_at: testedAt,
          ...(restoreCheck
            ? {
                restore_checked_at: testedAt,
                restore_check_status: "failure" as const,
              }
            : {}),
          last_test_status: "failure",
          last_test_error: reason,
          updated_at: new Date(),
        })
        .where(
          destinationSnapshotWhere(destinationId, orgId, destination.updated_at)
        )
        .returning()
      if (!failedRows[0]) {
        return c.json(
          {
            error: {
              code: "DESTINATION_CHANGED",
              message: "Storage destination changed while it was being tested",
            },
          },
          409
        )
      }
      return c.json(
        {
          error: {
            code: "DESTINATION_TEST_FAILED",
            message: "Storage destination test failed",
            reason,
          },
        },
        502
      )
    }
  })

  return router
}
