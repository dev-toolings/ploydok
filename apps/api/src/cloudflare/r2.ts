// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from "node:crypto"
import type { Db } from "@ploydok/db"
import type { R2Jurisdiction } from "@ploydok/shared"
import {
  isMissingObjectError,
  openObjectStore,
  type ObjectStoreConfig,
} from "../storage/object-store"
import {
  CloudflareError,
  type CloudflareClient,
  type CloudflareFetch,
} from "./client"
import { workspaceClient } from "./connection"
import type { R2KeyRef } from "./r2-keys"

const BUCKET_ITEM_WRITE = "Workers R2 Storage Bucket Item Write"
const KEY_READY_TIMEOUT_MS = 20_000

export interface IssuedR2Key extends R2KeyRef {
  secretAccessKey: string
}

const inJurisdiction = (jurisdiction: R2Jurisdiction) => ({
  "cf-r2-jurisdiction": jurisdiction,
})

export async function listR2Buckets(
  client: CloudflareClient,
  accountId: string,
  jurisdiction: R2Jurisdiction
): Promise<string[]> {
  const names: string[] = []
  const query = new URLSearchParams({ per_page: "1000" })
  for (;;) {
    const { result, result_info } = await client.request<{
      buckets?: Array<{ name: string }>
    }>(`/accounts/${accountId}/r2/buckets?${query}`, {
      headers: inJurisdiction(jurisdiction),
    })
    names.push(...(result?.buckets ?? []).map((bucket) => bucket.name))
    const next = result_info?.cursor
    if (!next || next === query.get("cursor")) return names
    query.set("cursor", next)
  }
}

/** Looks first, so that a retry after a partial failure reuses the bucket. */
export async function ensureR2Bucket(
  client: CloudflareClient,
  accountId: string,
  jurisdiction: R2Jurisdiction,
  bucket: string
): Promise<void> {
  const base = `/accounts/${accountId}/r2/buckets`
  const headers = inJurisdiction(jurisdiction)
  try {
    await client.request(`${base}/${bucket}`, { headers })
  } catch (error) {
    if (!(error instanceof CloudflareError) || error.status !== 404) throw error
    await client.request(base, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: bucket }),
    })
  }
}

/** Creates a key that can only read and write the objects of one bucket. */
export async function issueR2Key(
  client: CloudflareClient,
  accountId: string,
  jurisdiction: R2Jurisdiction,
  bucket: string
): Promise<IssuedR2Key> {
  const tokens = `/accounts/${accountId}/tokens`
  const { result: groups } = await client.request<
    Array<{ id: string; name: string }>
  >(`${tokens}/permission_groups`)
  const group = groups?.find(({ name }) => name === BUCKET_ITEM_WRITE)
  if (!group) throw new CloudflareError("CF_PERMISSION", 403)
  const { result: token } = await client.request<{ id: string; value: string }>(
    tokens,
    {
      method: "POST",
      body: JSON.stringify({
        name: `Ploydok R2 ${bucket}`,
        policies: [
          {
            effect: "allow",
            resources: {
              [`com.cloudflare.edge.r2.bucket.${accountId}_${jurisdiction}_${bucket}`]:
                "*",
            },
            permission_groups: [{ id: group.id }],
          },
        ],
      }),
    }
  )
  if (!token?.id || !token.value)
    throw new CloudflareError("CF_UNAVAILABLE", 502)
  return {
    // How R2 derives S3 credentials from an API token.
    accessKeyId: token.id,
    secretAccessKey: createHash("sha256").update(token.value).digest("hex"),
    cloudflareAccountId: accountId,
  }
}

export async function revokeR2Key(
  client: CloudflareClient,
  key: R2KeyRef
): Promise<void> {
  try {
    await client.request(
      `/accounts/${key.cloudflareAccountId}/tokens/${key.accessKeyId}`,
      { method: "DELETE" }
    )
  } catch (error) {
    // Already deleted at Cloudflare.
    if (!(error instanceof CloudflareError) || error.status !== 404) throw error
  }
}

/** Returns the keys that may still be active. */
export async function revokeR2Keys(
  db: Db,
  orgId: string,
  keys: R2KeyRef[],
  fetchFn?: CloudflareFetch
): Promise<R2KeyRef[]> {
  if (!keys.length) return []
  try {
    const { client } = await workspaceClient(db, orgId, fetchFn)
    const results = await Promise.allSettled(
      keys.map((key) => revokeR2Key(client, key))
    )
    return keys.filter((_, index) => results[index]!.status === "rejected")
  } catch {
    return keys
  }
}

/**
 * R2 refuses a new key until it has spread. Asks R2 itself, with a read of an
 * object that does not exist: "not found" proves that the key is accepted. A
 * key still refused at the end is reported by the destination test.
 */
export async function waitForR2Key(config: ObjectStoreConfig): Promise<void> {
  const store = await openObjectStore(config)
  const deadline = Date.now() + KEY_READY_TIMEOUT_MS
  try {
    while (Date.now() < deadline) {
      try {
        const found = await store.download(
          ".ploydok/key-check",
          AbortSignal.timeout(5_000)
        )
        found.destroy()
        return
      } catch (error) {
        if (isMissingObjectError(error)) return
      }
      await Bun.sleep(1_000)
    }
  } finally {
    store.close()
  }
}
