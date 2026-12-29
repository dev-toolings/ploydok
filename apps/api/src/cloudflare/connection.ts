// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq, ne } from "drizzle-orm"
import { nanoid } from "nanoid"
import type { z } from "zod"
import {
  app_cloudflare_cdn,
  cloudflare_connections,
  cloudflare_tunnels,
  type CloudflareConnectionRow,
  type Db,
} from "@ploydok/db"
import type { CloudflareZone } from "@ploydok/shared"
import { encryptField, decryptField } from "../github/app-credentials"
import {
  CloudflareClient,
  CloudflareError,
  type CloudflareFetch,
} from "./client"

export function cloudflareInput<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value)
  if (!result.success) throw new CloudflareError("CF_INVALID_INPUT")
  return result.data
}

export async function getOrgCloudflareConnection(db: Db, orgId: string) {
  const [row] = await db
    .select()
    .from(cloudflare_connections)
    .where(
      and(
        eq(cloudflare_connections.org_id, orgId),
        eq(cloudflare_connections.label, "Cloudflare")
      )
    )
    .limit(1)
  return row ?? null
}

export function getCloudflareToken(row: CloudflareConnectionRow) {
  return decryptField(
    row.api_token_enc as Buffer,
    row.api_token_nonce as Buffer
  )
}

export async function workspaceClient(
  db: Db,
  orgId: string,
  fetchFn?: CloudflareFetch
) {
  const connection = await getOrgCloudflareConnection(db, orgId)
  if (!connection) throw new CloudflareError("CF_CONNECT_FIRST", 409)
  const client = new CloudflareClient(
    await getCloudflareToken(connection),
    fetchFn
  )
  return { client, connection }
}

export function assertZoneHost(zone: CloudflareZone, hostname: string) {
  if (hostname !== zone.name && !hostname.endsWith("." + zone.name)) {
    throw new CloudflareError("CF_ZONE")
  }
}

export async function checkConnection(
  client: CloudflareClient,
  accountId?: string | null
) {
  await client.verifyToken(accountId)
  const zones = await client.listZones(accountId)
  if (!zones.length) throw new CloudflareError("CF_NO_ZONES", 403)
  const accounts = new Set(zones.map((z) => z.accountId).filter(Boolean))
  const account =
    accountId ?? (accounts.size === 1 ? zones[0]!.accountId : null)
  return { accountId: account, zones }
}

export async function connectionUsage(db: Db, id: string) {
  const sites = await db
    .select({ zoneId: app_cloudflare_cdn.zone_id })
    .from(app_cloudflare_cdn)
    .where(
      and(
        eq(app_cloudflare_cdn.connection_id, id),
        ne(app_cloudflare_cdn.status, "disabled")
      )
    )
  const tunnels = await db
    .select({ accountId: cloudflare_tunnels.account_id })
    .from(cloudflare_tunnels)
    .where(eq(cloudflare_tunnels.connection_id, id))
  return { sites, tunnels }
}

export async function saveConnection(
  db: Db,
  orgId: string,
  userId: string,
  token: string,
  checked: Awaited<ReturnType<typeof checkConnection>>
) {
  const previous = await getOrgCloudflareConnection(db, orgId)
  if (previous) {
    const { sites, tunnels } = await connectionUsage(db, previous.id)
    if (
      sites.some(
        (site) => !checked.zones.some((zone) => zone.id === site.zoneId)
      ) ||
      tunnels.some(
        (tunnel) =>
          !checked.zones.some((zone) => zone.accountId === tunnel.accountId)
      )
    ) {
      throw new CloudflareError("CF_IN_USE", 409)
    }
  }
  const encrypted = await encryptField(token)
  const values = {
    account_id: checked.accountId,
    api_token_enc: encrypted.enc,
    api_token_nonce: encrypted.nonce,
    created_by_user_id: userId,
    updated_at: new Date(),
  }
  const [saved] = await db
    .insert(cloudflare_connections)
    .values({ id: nanoid(), org_id: orgId, label: "Cloudflare", ...values })
    .onConflictDoUpdate({
      target: [cloudflare_connections.org_id, cloudflare_connections.label],
      set: values,
    })
    .returning()
  if (!saved) throw new CloudflareError("CF_UNAVAILABLE", 502)
  return saved
}
