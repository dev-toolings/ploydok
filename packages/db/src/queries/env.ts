// SPDX-License-Identifier: AGPL-3.0-only
//
// Env var queries — thin wrappers over Drizzle for the env vars feature.
// Values are encrypted at rest with AES-256-GCM / MASTER_KEY, matching
// secrets and project_env_vars. Callers decrypt before returning plaintext.
//
import { and, eq } from "drizzle-orm"
import { nanoid } from "nanoid"
import { env_vars } from "../schema"
import type { Db } from "../client"
import type { EnvVarRow } from "../schema"
import { decryptField, encryptField } from "../field-crypto"

export type { EnvVarRow }

export interface EnvVarInput {
  key: string
  value: string
  secret: boolean
}

export type EnvVarEncrypt = (
  plaintext: string
) => Promise<{ enc: Buffer; nonce: Buffer }>

export type EnvVarDecrypt = (enc: Buffer, nonce: Buffer) => Promise<string>

/**
 * Resolve the stored payload for one env var. Ciphertext wins; leftover
 * plaintext is only returned for rows the backfill has not reached yet.
 */
export async function readEnvVarValue(
  row: Pick<EnvVarRow, "key" | "value" | "value_enc" | "value_nonce">,
  decrypt: EnvVarDecrypt = decryptField
): Promise<string> {
  if (row.value_enc && row.value_nonce) {
    return decrypt(row.value_enc as Buffer, row.value_nonce as Buffer)
  }
  if (typeof row.value === "string") return row.value
  throw new Error(`Environment variable ${row.key} has no stored value`)
}

// ---------------------------------------------------------------------------
// listEnvForApp
// ---------------------------------------------------------------------------

/**
 * Returns all env vars for a given app, ordered by key ascending.
 * Values remain encrypted; the API layer decrypts and masks secret vars.
 */
export async function listEnvForApp(
  db: Db,
  appId: string
): Promise<EnvVarRow[]> {
  return db
    .select()
    .from(env_vars)
    .where(eq(env_vars.app_id, appId))
    .orderBy(env_vars.key)
}

// ---------------------------------------------------------------------------
// upsertEnvVars
// ---------------------------------------------------------------------------

/**
 * Replaces the entire env var set for an app (delete-then-insert in a
 * transaction). This "replace all" semantics keeps the PATCH endpoint simple
 * and avoids complex three-way merges on the server.
 *
 * Callers must ensure `vars` is already validated (UPPER_SNAKE_CASE keys, etc.).
 * Plaintext is encrypted before insert. The API passes encryptSecret so the
 * same keyring path as secrets is used, including the production keytar lookup.
 */
export async function upsertEnvVars(
  db: Db,
  appId: string,
  vars: EnvVarInput[],
  encrypt: EnvVarEncrypt = encryptField
): Promise<EnvVarRow[]> {
  const now = new Date()

  return db.transaction(async (tx) => {
    // 1. Delete all existing vars for this app.
    await tx.delete(env_vars).where(eq(env_vars.app_id, appId))

    if (vars.length === 0) return []

    // 2. Encrypt, then insert the new set. Plaintext is never persisted.
    const rows = await Promise.all(
      vars.map(async (v) => {
        const { enc, nonce } = await encrypt(v.value)
        return {
          id: nanoid(),
          app_id: appId,
          key: v.key,
          value: null,
          value_enc: enc,
          value_nonce: nonce,
          secret: v.secret,
          created_at: now,
          updated_at: now,
        }
      })
    )

    await tx.insert(env_vars).values(rows)

    // 3. Return the persisted rows ordered by key.
    return tx
      .select()
      .from(env_vars)
      .where(eq(env_vars.app_id, appId))
      .orderBy(env_vars.key)
  })
}

// ---------------------------------------------------------------------------
// deleteEnvVar
// ---------------------------------------------------------------------------

/**
 * Deletes a single env var by app + key.
 */
export async function deleteEnvVar(
  db: Db,
  appId: string,
  key: string
): Promise<void> {
  await db
    .delete(env_vars)
    .where(and(eq(env_vars.app_id, appId), eq(env_vars.key, key)))
}
