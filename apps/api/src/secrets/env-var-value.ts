// SPDX-License-Identifier: AGPL-3.0-only
import { decryptSecret } from "./crypto"
import { FatalDeployError } from "../worker/errors"

export type StoredEnvVarValue = {
  key: string
  value?: string | null
  value_enc?: Buffer | Uint8Array | null
  value_nonce?: Buffer | Uint8Array | null
}

/**
 * Decrypt one `env_vars` row with the same MASTER_KEY path as secrets.
 * Legacy plaintext is accepted only until the boot backfill encrypts it.
 */
export async function decryptEnvVarValue(
  row: StoredEnvVarValue,
  options: { fatal?: boolean } = {}
): Promise<string> {
  if (row.value_enc && row.value_nonce) {
    try {
      return await decryptSecret(
        Buffer.from(row.value_enc),
        Buffer.from(row.value_nonce)
      )
    } catch (err) {
      if (
        options.fatal &&
        err instanceof Error &&
        err.name === "OperationError"
      ) {
        throw new FatalDeployError(
          `Environment variable ${row.key} cannot be decrypted: it was saved with another MASTER_KEY. Enter its value again, or restore the previous key.`,
          err
        )
      }
      throw err
    }
  }
  if (typeof row.value === "string") return row.value
  throw new Error(`Environment variable ${row.key} has no stored value`)
}
