// SPDX-License-Identifier: AGPL-3.0-only
import { sql } from "drizzle-orm"
import type { Db } from "./client"
import { encryptField } from "./field-crypto"

type EnvVarBackfillRow = {
  id: string
  value: string | null
}

type DbExecutor = Pick<Db, "execute">
type TransactionalDb = {
  transaction<T>(callback: (tx: DbExecutor) => Promise<T>): Promise<T>
}

/**
 * Encrypt leftover plaintext `env_vars.value` rows with MASTER_KEY.
 *
 * The SQL migration only adds nullable ciphertext columns: AES-GCM needs the
 * application key. If MASTER_KEY is missing, rows stay readable as plaintext
 * and the next boot retries. After every row has ciphertext, `value` is
 * cleared so the secret is no longer stored in the clear.
 */
export async function backfillEnvVars(
  db: TransactionalDb,
  masterKey = Bun.env["MASTER_KEY"]
): Promise<{ encrypted: number; skipped: boolean }> {
  if (!masterKey) return { encrypted: 0, skipped: true }

  return db.transaction(async (tx) => {
    const rows = Array.from(
      await tx.execute<EnvVarBackfillRow>(sql`
        SELECT id, value
        FROM env_vars
        WHERE value_enc IS NULL
        FOR UPDATE
      `)
    )

    let encrypted = 0
    for (const row of rows) {
      const { enc, nonce } = await encryptField(row.value ?? "", masterKey)
      await tx.execute(sql`
        UPDATE env_vars
        SET value_enc = ${enc},
            value_nonce = ${nonce},
            value = NULL,
            updated_at = now()
        WHERE id = ${row.id}
          AND value_enc IS NULL
      `)
      encrypted += 1
    }

    return { encrypted, skipped: false }
  })
}
