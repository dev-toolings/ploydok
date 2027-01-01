// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq, inArray, ne, notExists } from "drizzle-orm"
import { nanoid } from "nanoid"
import type { z } from "zod"
import {
  app_cloudflare_cdn,
  apps,
  cloudflare_connections,
  cloudflare_oauth_grants,
  cloudflare_tunnels,
  domains,
  secrets,
  users,
  type CloudflareConnectionRow,
  type Db,
} from "@ploydok/db"
import {
  cloudflareGrantedFeatures,
  type CloudflareConnection,
  type CloudflareZone,
} from "@ploydok/shared"
import { encryptField, decryptField } from "../github/app-credentials"
import {
  CloudflareClient,
  CloudflareError,
  type CloudflareFetch,
} from "./client"
import {
  cloudflareRedirectUri,
  encryptTokens,
  exchangeCode,
  getGrant,
  getOAuthClient,
  getOAuthClientRow,
  grantAccessToken,
  grantStatus,
  revokeGrant,
  revokeToken,
  type PendingAuthorization,
  type TokenSet,
} from "./oauth"
import { workspaceR2Keys, type R2KeyRef } from "./r2-keys"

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

/**
 * The API token of the workspace, or null when it only uses OAuth. DNS-01 must
 * read this one: Caddy keeps the credential until the next renewal, months
 * later, while an OAuth access token lives a few hours.
 */
export async function getCloudflareApiToken(row: CloudflareConnectionRow) {
  if (!row.api_token_enc || !row.api_token_nonce) return null
  return decryptField(
    row.api_token_enc as Buffer,
    row.api_token_nonce as Buffer
  )
}

/** API calls use the OAuth grant when there is one, the API token otherwise. */
export async function workspaceClient(
  db: Db,
  orgId: string,
  fetchFn?: CloudflareFetch
) {
  const connection = await getOrgCloudflareConnection(db, orgId)
  if (!connection) throw new CloudflareError("CF_CONNECT_FIRST", 409)
  const token = (await getGrant(db, connection.id))
    ? await grantAccessToken(db, connection.id, { fetchFn })
    : await getCloudflareApiToken(connection)
  if (!token) throw new CloudflareError("CF_CONNECT_FIRST", 409)
  return { client: new CloudflareClient(token, fetchFn), connection }
}

const ZONES_CACHE_TTL_MS = 60_000
const zonesCache = new Map<
  string,
  { expires: number; zones: CloudflareZone[] }
>()
const zonesInFlight = new Map<string, Promise<CloudflareZone[]>>()
const zonesCacheGeneration = new Map<string, number>()

const TUNNELS_CACHE_TTL_MS = 30_000
const tunnelsCache = new Map<string, { expires: number; tunnels: unknown }>()
const tunnelsInFlight = new Map<string, Promise<unknown>>()
const tunnelsCacheGeneration = new Map<string, number>()

function bumpCacheGeneration(
  generation: Map<string, number>,
  cache: Map<string, unknown>,
  inFlight: Map<string, unknown>,
  match: (key: string) => boolean
) {
  const keys = new Set([
    ...cache.keys(),
    ...inFlight.keys(),
    ...generation.keys(),
  ])
  for (const key of keys) {
    if (!match(key)) continue
    generation.set(key, (generation.get(key) ?? 0) + 1)
    cache.delete(key)
    inFlight.delete(key)
  }
}

export function clearZonesCache(orgId: string) {
  bumpCacheGeneration(zonesCacheGeneration, zonesCache, zonesInFlight, (key) =>
    key.startsWith(orgId + ":")
  )
}

export function clearTunnelsCache(org: string, accountId?: string) {
  bumpCacheGeneration(
    tunnelsCacheGeneration,
    tunnelsCache,
    tunnelsInFlight,
    (key) =>
      key.startsWith(org + ":") && (!accountId || key.endsWith(":" + accountId))
  )
}

export async function listCachedTunnels<T>(
  cacheKey: string,
  refresh: boolean,
  load: () => Promise<T>
): Promise<T> {
  const now = Date.now()
  if (!refresh) {
    const hit = tunnelsCache.get(cacheKey)
    if (hit) {
      if (hit.expires > now) return hit.tunnels as T
      tunnelsCache.delete(cacheKey)
    }
    const pending = tunnelsInFlight.get(cacheKey)
    if (pending) return pending as Promise<T>
  }
  if (!tunnelsCacheGeneration.has(cacheKey))
    tunnelsCacheGeneration.set(cacheKey, 0)
  const generation = tunnelsCacheGeneration.get(cacheKey) ?? 0
  const request = load()
    .then((tunnels) => {
      if ((tunnelsCacheGeneration.get(cacheKey) ?? 0) === generation) {
        tunnelsCache.set(cacheKey, {
          expires: Date.now() + TUNNELS_CACHE_TTL_MS,
          tunnels,
        })
      }
      return tunnels
    })
    .finally(() => {
      if (tunnelsInFlight.get(cacheKey) === request)
        tunnelsInFlight.delete(cacheKey)
    })
  tunnelsInFlight.set(cacheKey, request)
  return request
}

export async function listConnectionZones(
  orgId: string,
  connection: CloudflareConnectionRow,
  client: CloudflareClient,
  options: { fetchFn?: CloudflareFetch | undefined; refresh?: boolean } = {}
): Promise<CloudflareZone[]> {
  if (options.fetchFn) return client.listZones(connection.account_id)
  const cacheKey = `${orgId}:${connection.id}:${connection.account_id ?? ""}`
  const now = Date.now()
  if (!options.refresh) {
    const hit = zonesCache.get(cacheKey)
    if (hit) {
      if (hit.expires > now) return hit.zones
      zonesCache.delete(cacheKey)
    }
    const pending = zonesInFlight.get(cacheKey)
    if (pending) return pending
  }
  if (!zonesCacheGeneration.has(cacheKey)) zonesCacheGeneration.set(cacheKey, 0)
  const generation = zonesCacheGeneration.get(cacheKey) ?? 0
  const request = client
    .listZones(connection.account_id)
    .then((zones) => {
      if ((zonesCacheGeneration.get(cacheKey) ?? 0) === generation) {
        zonesCache.set(cacheKey, {
          expires: Date.now() + ZONES_CACHE_TTL_MS,
          zones,
        })
      }
      return zones
    })
    .finally(() => {
      if (zonesInFlight.get(cacheKey) === request)
        zonesInFlight.delete(cacheKey)
    })
  zonesInFlight.set(cacheKey, request)
  return request
}

/** The workspace client, once the connection is known to reach the account. */
export async function accountClient(
  db: Db,
  orgId: string,
  accountId: string,
  fetchFn?: CloudflareFetch
) {
  const { client, connection } = await workspaceClient(db, orgId, fetchFn)
  if (connection.account_id) {
    if (connection.account_id !== accountId)
      throw new CloudflareError("CF_ZONE", 403)
  } else {
    const zones = await listConnectionZones(orgId, connection, client, {
      fetchFn,
    })
    if (!zones.some((z) => z.accountId === accountId))
      throw new CloudflareError("CF_ZONE", 403)
  }
  return { client, connection }
}

export async function describeConnection(
  db: Db,
  orgId: string,
  canManage: boolean
): Promise<CloudflareConnection> {
  const [row, client] = await Promise.all([
    getOrgCloudflareConnection(db, orgId),
    getOAuthClientRow(db),
  ])
  const [granted] = row
    ? await db
        .select({ grant: cloudflare_oauth_grants, by: users.display_name })
        .from(cloudflare_oauth_grants)
        .leftJoin(
          users,
          eq(users.id, cloudflare_oauth_grants.granted_by_user_id)
        )
        .where(eq(cloudflare_oauth_grants.connection_id, row.id))
        .limit(1)
    : []
  return {
    connected: !!row,
    method: granted ? "oauth" : row ? "token" : null,
    accountId: row?.account_id ?? null,
    hasApiToken: !!row?.api_token_enc,
    oauth: granted
      ? {
          status: grantStatus(granted.grant, client?.client_id ?? null),
          features: cloudflareGrantedFeatures(granted.grant.scopes),
          grantedBy: granted.by,
          grantedAt: granted.grant.granted_at.toISOString(),
          refreshedAt: granted.grant.refreshed_at.toISOString(),
        }
      : null,
    client: {
      configured: !!client,
      canManage,
      redirectUri: cloudflareRedirectUri(),
    },
  }
}

function zoneCovers(zone: CloudflareZone, hostname: string) {
  return hostname === zone.name || hostname.endsWith("." + zone.name)
}

export function assertZoneHost(zone: CloudflareZone, hostname: string) {
  if (!zoneCovers(zone, hostname)) {
    throw new CloudflareError("CF_ZONE")
  }
}

export async function checkConnection(
  client: CloudflareClient,
  accountId?: string | null
) {
  await client.verifyToken(accountId)
  return checkZones(client, accountId)
}

/** OAuth tokens skip verifyToken: that endpoint only knows API tokens. */
export async function checkZones(
  client: CloudflareClient,
  accountId?: string | null
) {
  const zones = await client.listZones(accountId)
  if (!zones.length) throw new CloudflareError("CF_NO_ZONES", 403)
  const accounts = new Set(zones.map((z) => z.accountId).filter(Boolean))
  const account =
    accountId ?? (accounts.size === 1 ? zones[0]!.accountId : null)
  return { accountId: account, zones }
}

export async function connectionUsage(db: Db, orgId: string, id: string) {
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
  // Mirrors getCloudflareDns01Config: an app without its own runtime token
  // renews its DNS-01 certificates with the workspace API token.
  const dnsDomains = await db
    .select({ hostname: domains.hostname })
    .from(domains)
    .innerJoin(apps, eq(apps.id, domains.app_id))
    .innerJoin(
      cloudflare_connections,
      eq(cloudflare_connections.org_id, apps.project_id)
    )
    .where(
      and(
        eq(cloudflare_connections.id, id),
        eq(domains.tls_mode, "dns01"),
        eq(domains.dns01_provider, "cloudflare"),
        notExists(
          db
            .select({ id: secrets.id })
            .from(secrets)
            .where(
              and(
                eq(secrets.app_id, apps.id),
                eq(secrets.scope, "shared"),
                inArray(secrets.phase, ["runtime", "both"]),
                eq(secrets.key, "CLOUDFLARE_API_TOKEN")
              )
            )
        )
      )
    )
  return {
    sites,
    tunnels,
    dnsDomains,
    r2Keys: await workspaceR2Keys(db, orgId),
  }
}

type Usage = Awaited<ReturnType<typeof connectionUsage>>

/** A new credential must still reach everything the old one was used for. */
function assertCovered(usage: Partial<Usage>, zones: CloudflareZone[]) {
  const { sites = [], tunnels = [], dnsDomains = [], r2Keys = [] } = usage
  if (
    sites.some((site) => !zones.some((zone) => zone.id === site.zoneId)) ||
    tunnels.some(
      (tunnel) => !zones.some((zone) => zone.accountId === tunnel.accountId)
    ) ||
    r2Keys.some(
      (key) => !zones.some((zone) => zone.accountId === key.cloudflareAccountId)
    ) ||
    dnsDomains.some(
      ({ hostname }) => !zones.some((zone) => zoneCovers(zone, hostname))
    )
  ) {
    throw new CloudflareError("CF_IN_USE", 409)
  }
}

/** Without access to the tokens, the R2 keys we created cannot be revoked. */
async function assertRevokesR2Keys(client: CloudflareClient, keys: R2KeyRef[]) {
  for (const account of new Set(keys.map((key) => key.cloudflareAccountId))) {
    try {
      await client.request(`/accounts/${account}/tokens/permission_groups`)
    } catch (error) {
      throw error instanceof CloudflareError && error.status === 403
        ? new CloudflareError("CF_IN_USE", 409)
        : error
    }
  }
}

async function upsertConnection(
  db: Pick<Db, "insert">,
  orgId: string,
  userId: string,
  values: Partial<
    Pick<
      CloudflareConnectionRow,
      "account_id" | "api_token_enc" | "api_token_nonce"
    >
  >
) {
  const set = { ...values, created_by_user_id: userId, updated_at: new Date() }
  const [saved] = await db
    .insert(cloudflare_connections)
    .values({ id: nanoid(), org_id: orgId, label: "Cloudflare", ...set })
    .onConflictDoUpdate({
      target: [cloudflare_connections.org_id, cloudflare_connections.label],
      set,
    })
    .returning()
  if (!saved) throw new CloudflareError("CF_UNAVAILABLE", 502)
  return saved
}

type Checked = Awaited<ReturnType<typeof checkZones>>

/** Saves an API token. Next to an OAuth grant it only serves DNS-01. */
export async function saveConnection(
  db: Db,
  orgId: string,
  userId: string,
  token: string,
  checked: Checked,
  fetchFn?: CloudflareFetch
) {
  const previous = await getOrgCloudflareConnection(db, orgId)
  const grant = previous && (await getGrant(db, previous.id))
  if (previous) {
    const usage = await connectionUsage(db, orgId, previous.id)
    assertCovered(
      grant ? { dnsDomains: usage.dnsDomains } : usage,
      checked.zones
    )
    if (!grant)
      await assertRevokesR2Keys(
        new CloudflareClient(token, fetchFn),
        usage.r2Keys
      )
  }
  const encrypted = await encryptField(token)
  clearZonesCache(orgId)
  clearTunnelsCache(orgId)
  return upsertConnection(db, orgId, userId, {
    ...(grant ? {} : { account_id: checked.accountId }),
    api_token_enc: encrypted.enc,
    api_token_nonce: encrypted.nonce,
  })
}

/** Trades the code for tokens, checks what they reach, then saves them. */
export async function completeAuthorization(
  db: Db,
  pending: PendingAuthorization,
  code: string,
  fetchFn?: CloudflareFetch
) {
  const client = await getOAuthClient(db)
  if (!client) throw new CloudflareError("CF_OAUTH_CLIENT", 409)
  const tokens = await exchangeCode(client, code, pending.verifier, fetchFn)
  try {
    const { refreshToken } = tokens
    if (!refreshToken) throw new CloudflareError("CF_OAUTH_NO_REFRESH", 409)
    const checked = await checkZones(
      new CloudflareClient(tokens.accessToken, fetchFn)
    )
    const scopes = tokens.scopes ?? pending.scopes
    await saveGrant(
      db,
      pending,
      client.id,
      { ...tokens, refreshToken, scopes },
      checked,
      fetchFn
    )
  } catch (error) {
    // Never leave a live token behind that nobody can see or revoke here.
    await revokeToken(
      client,
      tokens.refreshToken ?? tokens.accessToken,
      fetchFn
    ).catch(() => undefined)
    throw error
  }
}

/** Saves an OAuth grant and ends the one it replaces. */
async function saveGrant(
  db: Db,
  { orgId, userId }: Pick<PendingAuthorization, "orgId" | "userId">,
  clientId: string,
  tokens: TokenSet & { refreshToken: string; scopes: string[] },
  checked: Checked,
  fetchFn?: CloudflareFetch
) {
  const previous = await getOrgCloudflareConnection(db, orgId)
  const replaced = previous && (await getGrant(db, previous.id))
  if (previous) {
    const { sites, tunnels, r2Keys } = await connectionUsage(
      db,
      orgId,
      previous.id
    )
    assertCovered({ sites, tunnels, r2Keys }, checked.zones)
    // Without this access, the keys we created could no longer be revoked.
    if (
      r2Keys.length &&
      !cloudflareGrantedFeatures(tokens.scopes).includes("r2")
    )
      throw new CloudflareError("CF_IN_USE", 409)
  }
  const encrypted = await encryptTokens(tokens)
  const now = new Date()
  const values = {
    client_id: clientId,
    access_token_enc: encrypted.access_token_enc,
    access_token_nonce: encrypted.access_token_nonce,
    refresh_token_enc: encrypted.refresh_token_enc!,
    refresh_token_nonce: encrypted.refresh_token_nonce!,
    expires_at: tokens.expiresAt,
    scopes: tokens.scopes,
    status: "active" as const,
    granted_by_user_id: userId,
    granted_at: now,
    refreshed_at: now,
  }
  await db.transaction(async (tx) => {
    const { id } = await upsertConnection(tx, orgId, userId, {
      account_id: checked.accountId,
    })
    await tx
      .insert(cloudflare_oauth_grants)
      .values({ connection_id: id, ...values })
      .onConflictDoUpdate({
        target: cloudflare_oauth_grants.connection_id,
        set: values,
      })
  })
  clearZonesCache(orgId)
  clearTunnelsCache(orgId)
  if (replaced) await revokeGrant(db, replaced, fetchFn)
}

/**
 * Forgets one credential, or both. Refuses while something still depends on
 * it. Returns false when Cloudflare did not confirm the end of the OAuth grant.
 */
export async function removeCredentials(
  db: Db,
  orgId: string,
  target: "oauth" | "token" | "all",
  fetchFn?: CloudflareFetch
): Promise<{ revoked: boolean }> {
  const connection = await getOrgCloudflareConnection(db, orgId)
  if (!connection) return { revoked: true }
  const grant = await getGrant(db, connection.id)
  const token = await getCloudflareApiToken(connection)
  const keepsGrant = target === "token" && !!grant
  const keepsToken = target === "oauth" && !!token
  const { sites, tunnels, dnsDomains, r2Keys } = await connectionUsage(
    db,
    orgId,
    connection.id
  )
  if (dnsDomains.length && token && !keepsToken)
    throw new CloudflareError("CF_IN_USE", 409)
  // The stored account came from the grant: the token may reach others.
  let accountId: string | null = null
  if (!keepsGrant && (sites.length || tunnels.length || r2Keys.length)) {
    if (!keepsToken) throw new CloudflareError("CF_IN_USE", 409)
    // The API token takes over the calls the grant was serving.
    const client = new CloudflareClient(token!, fetchFn)
    const checked = await checkConnection(client, connection.account_id)
    assertCovered({ sites, tunnels, r2Keys }, checked.zones)
    await assertRevokesR2Keys(client, r2Keys)
    accountId = checked.accountId
  }
  const where = eq(cloudflare_connections.id, connection.id)
  if (!keepsGrant && !keepsToken) {
    await db.delete(cloudflare_connections).where(where)
  } else if (keepsToken) {
    await db.transaction(async (tx) => {
      await tx
        .delete(cloudflare_oauth_grants)
        .where(eq(cloudflare_oauth_grants.connection_id, connection.id))
      await tx
        .update(cloudflare_connections)
        .set({ account_id: accountId, updated_at: new Date() })
        .where(where)
    })
  } else {
    await db
      .update(cloudflare_connections)
      .set({
        api_token_enc: null,
        api_token_nonce: null,
        updated_at: new Date(),
      })
      .where(where)
  }
  clearZonesCache(orgId)
  clearTunnelsCache(orgId)
  return {
    revoked: !grant || keepsGrant || (await revokeGrant(db, grant, fetchFn)),
  }
}
