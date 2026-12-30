// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq } from "drizzle-orm"
import { secrets, storage_destinations, type Db } from "@ploydok/db"

/** Where to revoke an S3 key that Ploydok created. */
export interface R2KeyRef {
  accessKeyId: string
  cloudflareAccountId: string
}

/**
 * The credentials of a destination, as encrypted. `cloudflareAccountId` marks a
 * key that Ploydok created. `pendingRevocations` holds the replaced keys that
 * Cloudflare could not revoke yet: deleting the destination tries again.
 */
type StoredCredentials = Partial<R2KeyRef> & {
  pendingRevocations?: R2KeyRef[]
}

export const destinationSecretId = (destinationId: string) =>
  `storage-destination-secret-${destinationId}`

/**
 * The keys of ours that a destination holds. Pasted ones are never listed.
 * `unreadable` means that the secret cannot be decrypted: it may hold one.
 */
export async function readR2Keys(
  db: Pick<Db, "select">,
  destinationId: string
): Promise<{ current: R2KeyRef | null; all: R2KeyRef[]; unreadable: boolean }> {
  const [secret] = await db
    .select()
    .from(secrets)
    .where(eq(secrets.id, destinationSecretId(destinationId)))
    .limit(1)
  if (!secret) return { current: null, all: [], unreadable: false }
  let stored: StoredCredentials
  try {
    const { decryptSecret } = await import("../secrets/crypto")
    stored = JSON.parse(
      await decryptSecret(
        secret.value_ciphertext as Buffer,
        secret.nonce as Buffer
      )
    )
  } catch {
    return { current: null, all: [], unreadable: true }
  }
  const current =
    stored.cloudflareAccountId && stored.accessKeyId
      ? {
          accessKeyId: stored.accessKeyId,
          cloudflareAccountId: stored.cloudflareAccountId,
        }
      : null
  return {
    current,
    all: [...(current ? [current] : []), ...(stored.pendingRevocations ?? [])],
    unreadable: false,
  }
}

/** Every key of the workspace that only its Cloudflare connection can revoke. */
export async function workspaceR2Keys(db: Db, orgId: string) {
  const rows = await db
    .select({ id: storage_destinations.id })
    .from(storage_destinations)
    .where(
      and(
        eq(storage_destinations.org_id, orgId),
        eq(storage_destinations.kind, "s3")
      )
    )
  const keys = await Promise.all(rows.map(({ id }) => readR2Keys(db, id)))
  return keys.flatMap(({ all }) => all)
}
