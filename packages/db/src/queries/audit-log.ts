// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from "node:crypto"
import { desc, eq, inArray, is, isNotNull, sql } from "drizzle-orm"
import { PgTransaction } from "drizzle-orm/pg-core"
import {
  api_tokens,
  apps,
  audit_anchors,
  audit_log,
  databases,
  org_github_installations,
  provider_installations,
  services,
} from "../schema"
import type { Db } from "../client"

export type AuditLogSignedRow = typeof audit_log.$inferSelect
export type AuditAnchorsRow = typeof audit_anchors.$inferSelect

/**
 * Canonical payload format for Ed25519 signing (v1):
 * "v1\n<id>\n<created_at_iso>\n<user_id|->\n<action>\n<target_type>\n<target_id>\n<sha256_hex(metadata_string)>\n<prev_hash|->\n<hash>"
 *
 * The signature is computed over this exact format as a Uint8Array.
 */
function buildCanonicalPayload(entry: {
  id: number
  created_at: Date
  user_id: string | null
  action: string
  target_type: string
  target_id: string
  metadata: string
  prev_hash: string | null
  hash: string | null
}): Uint8Array {
  const metadataHash = createHash("sha256").update(entry.metadata).digest("hex")
  const lines = [
    "v1",
    String(entry.id),
    entry.created_at.toISOString(),
    entry.user_id ?? "->",
    entry.action,
    entry.target_type,
    entry.target_id,
    metadataHash,
    entry.prev_hash ?? "->",
    entry.hash ?? "->",
  ]
  return new TextEncoder().encode(lines.join("\n"))
}

function computeHash(prev_hash: string | null, canonical: string): string {
  if (prev_hash) {
    return createHash("sha256")
      .update(prev_hash + canonical)
      .digest("hex")
  }
  return createHash("sha256").update(canonical).digest("hex")
}

export interface AuditEntryInput {
  user_id: string | null
  action: string
  target_type: string
  target_id: string
  metadata?: Record<string, unknown> | string
  created_at: Date
  /**
   * Organization the event belongs to. When omitted, it is looked up from the
   * target. Pass null for an event that belongs to no organization.
   */
  org_id?: string | null
}

/** Target types whose target_id is a row that belongs to an organization. */
const TARGET_TABLES = {
  app: apps,
  // Secret events carry the id of the app that owns the secret.
  secret: apps,
  database: databases,
  service: services,
} as const

/**
 * The organization of each entry, in order. The audit page only lists rows that
 * have one, so a writer that forgets org_id must not hide its events.
 */
async function resolveOrgIds(
  tx: Pick<Db, "select">,
  entries: AuditEntryInput[]
): Promise<(string | null)[]> {
  const orgByTarget = new Map<string, string>()
  for (const [type, table] of Object.entries(TARGET_TABLES)) {
    const ids = entries
      .filter((e) => e.org_id === undefined && e.target_type === type)
      .map((e) => e.target_id)
    if (ids.length === 0) continue
    const rows = await tx
      .select({ id: table.id, org_id: table.project_id })
      .from(table)
      .where(inArray(table.id, [...new Set(ids)]))
    for (const row of rows) orgByTarget.set(`${type}:${row.id}`, row.org_id)
  }

  const tokenIds = entries
    .filter((e) => e.org_id === undefined && e.target_type === "api_token")
    .map((e) => e.target_id)
  if (tokenIds.length > 0) {
    const rows = await tx
      .select({ id: api_tokens.id, org_id: api_tokens.org_id })
      .from(api_tokens)
      .where(inArray(api_tokens.id, [...new Set(tokenIds)]))
    for (const row of rows) {
      if (row.org_id) orgByTarget.set(`api_token:${row.id}`, row.org_id)
    }
  }

  const githubAppIds = entries
    .filter((e) => e.org_id === undefined && e.target_type === "github_app")
    .map((e) => e.target_id)
  if (githubAppIds.length > 0) {
    const rows = await tx
      .select({
        app_id: provider_installations.github_app_id,
        org_id: org_github_installations.org_id,
      })
      .from(org_github_installations)
      .innerJoin(
        provider_installations,
        eq(
          provider_installations.id,
          org_github_installations.installation_id
        )
      )
      .where(
        inArray(provider_installations.github_app_id, [...new Set(githubAppIds)])
      )
    const orgsByApp = new Map<string, Set<string>>()
    for (const row of rows) {
      if (!row.app_id) continue
      const orgs = orgsByApp.get(row.app_id) ?? new Set<string>()
      orgs.add(row.org_id)
      orgsByApp.set(row.app_id, orgs)
    }
    for (const [appId, orgs] of orgsByApp) {
      if (orgs.size === 1) {
        orgByTarget.set(`github_app:${appId}`, [...orgs][0]!)
      }
    }
  }

  return entries.map((e) => {
    if (e.org_id !== undefined) return e.org_id || null
    if (e.target_type === "organization") return e.target_id
    return orgByTarget.get(`${e.target_type}:${e.target_id}`) ?? null
  })
}

/** Appends entries in order, in one transaction and one lock acquisition. */
async function appendToChain(
  db: Pick<Db, "transaction">,
  entries: AuditEntryInput[]
): Promise<AuditLogSignedRow[]> {
  return await db.transaction(async (tx) => {
    // Before the lock, so the lookups do not hold up other writers.
    const orgIds = await resolveOrgIds(tx, entries)

    // The lock must be its own statement: under READ COMMITTED the tail read
    // then takes a snapshot that includes the previous writer's commit.
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended('ploydok:audit_log:chain', 0))`
    )
    // Historical rows without a hash stay as they are. The chain resumes from
    // the last hashed row.
    const [tail] = await tx
      .select({ hash: audit_log.hash })
      .from(audit_log)
      .where(isNotNull(audit_log.hash))
      .orderBy(desc(audit_log.id))
      .limit(1)

    let prev_hash = tail?.hash ?? null
    const values = entries.map((entry, index) => {
      const metadata =
        typeof entry.metadata === "string"
          ? entry.metadata
          : JSON.stringify(entry.metadata || {})
      const canonical = `${entry.action}|${entry.target_type}|${entry.target_id}|${metadata}`
      const hash = computeHash(prev_hash, canonical)
      const row = {
        user_id: entry.user_id,
        action: entry.action,
        target_type: entry.target_type,
        target_id: entry.target_id,
        metadata,
        created_at: entry.created_at,
        prev_hash,
        hash,
        org_id: orgIds[index] ?? null,
      }
      prev_hash = hash
      return row
    })
    return await tx.insert(audit_log).values(values).returning()
  })
}

interface PendingAppend {
  entry: AuditEntryInput
  resolve: (row: AuditLogSignedRow) => void
  reject: (err: unknown) => void
}

const MAX_BATCH = 100
const pendingByDb = new WeakMap<object, PendingAppend[]>()

/** True when Postgres refused the data itself (SQLSTATE classes 22 and 23). */
function isRejectedData(err: unknown): boolean {
  const cause = (err as { cause?: unknown } | null)?.cause ?? err
  const code = (cause as { code?: unknown } | null)?.code
  return typeof code === "string" && /^2[23]/.test(code)
}

async function appendPending(
  db: Pick<Db, "transaction">,
  batch: PendingAppend[]
): Promise<void> {
  try {
    const rows = await appendToChain(
      db,
      batch.map((item) => item.entry)
    )
    batch.forEach((item, index) => item.resolve(rows[index]!))
  } catch (err) {
    if (batch.length > 1 && isRejectedData(err)) {
      // One invalid entry must not cost the others their row.
      for (const item of batch) await appendPending(db, [item])
      return
    }
    for (const item of batch) item.reject(err)
  }
}

async function drainPending(
  db: Pick<Db, "transaction">,
  pending: PendingAppend[]
): Promise<void> {
  while (pending.length > 0) {
    await appendPending(db, pending.splice(0, MAX_BATCH))
  }
  pendingByDb.delete(db)
}

/**
 * The only way to add a row to audit_log: every entry extends the hash chain.
 * Resolves once the row is committed, rejects if it could not be written.
 *
 * Appends are serialized across processes by a transaction scoped advisory
 * lock. Entries that arrive while one is being written share the next
 * transaction, so a burst uses one pool connection and few commits.
 *
 * Given a transaction, the row commits or rolls back with it and the lock is
 * held until it ends: insert the audit row last, do no network call after it,
 * and never write another audit row through the pool meanwhile.
 */
export async function insertAuditEntry(
  db: Pick<Db, "transaction">,
  entry: AuditEntryInput
): Promise<AuditLogSignedRow> {
  if (is(db, PgTransaction)) {
    const [row] = await appendToChain(db, [entry])
    return row!
  }

  return await new Promise<AuditLogSignedRow>((resolve, reject) => {
    const item = { entry, resolve, reject }
    const pending = pendingByDb.get(db)
    if (pending) {
      pending.push(item)
      return
    }
    const started = [item]
    pendingByDb.set(db, started)
    void drainPending(db, started)
  })
}

/**
 * Insert an audit log entry with an optional Ed25519 signature.
 *
 * The signature covers the row id, so it is requested once the row is committed
 * and the chain lock released: a slow agent never blocks other writers. If
 * signFn returns null or throws, the row stays with signature=NULL, key_id=NULL.
 */
export async function insertAuditLogSigned(
  db: Db,
  entry: AuditEntryInput,
  signFn?: (
    canonical: Uint8Array
  ) => Promise<{ signature: string; keyId: string } | null>
): Promise<AuditLogSignedRow | null> {
  const inserted = await insertAuditEntry(db, entry)
  if (!signFn) return inserted

  try {
    const result = await signFn(buildCanonicalPayload(inserted))
    if (!result) return inserted
    const updated = await db
      .update(audit_log)
      .set({ signature: result.signature, key_id: result.keyId })
      .where(eq(audit_log.id, inserted.id))
      .returning()
    return updated[0] || inserted
  } catch (err) {
    // Log and continue with unsigned entry
    console.warn("Failed to sign audit log entry:", err)
    return inserted
  }
}

/**
 * Get the audit log chain tail (most recent entries).
 * Returns entries ordered by id DESC.
 */
export async function getAuditChainTail(
  db: Db,
  limit: number = 10
): Promise<AuditLogSignedRow[]> {
  return await db
    .select()
    .from(audit_log)
    .orderBy(desc(audit_log.id))
    .limit(limit)
}

/**
 * Get the latest audit anchor.
 */
export async function getLatestAnchor(db: Db): Promise<AuditAnchorsRow | null> {
  const result = await db
    .select()
    .from(audit_anchors)
    .orderBy(desc(audit_anchors.id))
    .limit(1)

  return result[0] || null
}

/**
 * Insert an audit anchor.
 */
export async function insertAuditAnchor(
  db: Db,
  data: {
    headAuditId: number
    headHash: string
    signature: string
    keyId: string
    signedAt: Date
  }
): Promise<AuditAnchorsRow> {
  const result = await db
    .insert(audit_anchors)
    .values({
      head_audit_id: data.headAuditId,
      head_hash: data.headHash,
      signature: data.signature,
      key_id: data.keyId,
      signed_at: data.signedAt,
    })
    .returning()

  return result[0]!
}

