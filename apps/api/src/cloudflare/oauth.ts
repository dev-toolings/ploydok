// SPDX-License-Identifier: AGPL-3.0-only
import { createHash, randomBytes } from "node:crypto"
import { eq } from "drizzle-orm"
import { z } from "zod"
import {
  cloudflare_oauth_client,
  cloudflare_oauth_grants,
  createRedis,
  type CloudflareOAuthGrantRow,
  type Db,
} from "@ploydok/db"
import {
  CLOUDFLARE_FEATURE_SCOPES,
  type CloudflareFeature,
} from "@ploydok/shared"
import { env } from "../env"
import { decryptField, encryptField } from "../github/app-credentials"
import { CloudflareError, type CloudflareFetch } from "./client"

const OAUTH_BASE = "https://dash.cloudflare.com/oauth2"
const CLIENT_ROW = "singleton"
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"])
/** Renew early enough for a multi-step operation to finish on one token. */
const REFRESH_SKEW_MS = 5 * 60_000
const STATE_TTL_SECONDS = 15 * 60

export interface OAuthClient {
  id: string
  secret: string
}

export interface TokenSet {
  accessToken: string
  refreshToken: string | null
  expiresAt: Date
  /** Null when Cloudflare granted exactly what was asked (RFC 6749, 5.1). */
  scopes: string[] | null
}

export function cloudflareRedirectUri(
  origin = env.WEB_ORIGIN,
  nodeEnv = env.NODE_ENV
) {
  assertRedirectMatchesEnv(nodeEnv, origin)
  return new URL("/cloudflare/callback", origin).toString()
}

/** Local callbacks stay on loopback. Production callbacks stay on https. */
export function assertRedirectMatchesEnv(
  nodeEnv: typeof env.NODE_ENV,
  origin: string
) {
  const url = new URL(origin)
  const loopback = LOOPBACK.has(url.hostname)
  if (nodeEnv === "prod" && (url.protocol !== "https:" || loopback))
    throw new CloudflareError("CF_OAUTH_ORIGIN", 409)
  if (nodeEnv === "dev" && !loopback)
    throw new CloudflareError("CF_OAUTH_ORIGIN", 409)
}

/**
 * Cloudflare answers a bad redirect_uri with /oauth/error before any consent
 * screen. Catch that here so the browser stays in Ploydok.
 */
export async function assertAuthorizeAccepted(
  authorizeUrl: string,
  fetchFn: CloudflareFetch = fetch
) {
  let res: Response
  try {
    res = await fetchFn(authorizeUrl, { method: "GET", redirect: "manual" })
  } catch {
    throw new CloudflareError("CF_UNAVAILABLE", 502)
  }
  const location = res.headers.get("location")
  if (!location) return
  const next = new URL(location, authorizeUrl)
  const description = next.searchParams.get("error_description") ?? ""
  if (
    next.pathname === "/oauth/error" ||
    next.searchParams.get("error") === "invalid_request" ||
    description.includes("redirect_uri")
  ) {
    throw new CloudflareError(
      "CF_OAUTH_REDIRECT",
      409,
      new URL(authorizeUrl).searchParams.get("redirect_uri") ?? undefined
    )
  }
}

// ---------------------------------------------------------------------------
// OAuth client of this instance
// ---------------------------------------------------------------------------

export async function getOAuthClientRow(db: Db) {
  const [row] = await db
    .select()
    .from(cloudflare_oauth_client)
    .where(eq(cloudflare_oauth_client.id, CLIENT_ROW))
    .limit(1)
  return row ?? null
}

export async function getOAuthClient(db: Db): Promise<OAuthClient | null> {
  const row = await getOAuthClientRow(db)
  if (!row) return null
  return {
    id: row.client_id,
    secret: await decryptField(
      row.client_secret_enc as Buffer,
      row.client_secret_nonce as Buffer
    ),
  }
}

export async function saveOAuthClient(
  db: Db,
  client: OAuthClient,
  userId: string
) {
  const secret = await encryptField(client.secret)
  const values = {
    client_id: client.id,
    client_secret_enc: secret.enc,
    client_secret_nonce: secret.nonce,
    updated_by_user_id: userId,
    updated_at: new Date(),
  }
  await db
    .insert(cloudflare_oauth_client)
    .values({ id: CLIENT_ROW, ...values })
    .onConflictDoUpdate({ target: cloudflare_oauth_client.id, set: values })
}

export async function deleteOAuthClient(db: Db) {
  await db
    .delete(cloudflare_oauth_client)
    .where(eq(cloudflare_oauth_client.id, CLIENT_ROW))
}

// ---------------------------------------------------------------------------
// Cloudflare OAuth endpoints
// ---------------------------------------------------------------------------

const tokenAnswer = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.number().positive(),
  scope: z.string().optional(),
})

/** Error bodies stay here: they can quote the submitted credentials. */
async function oauthRequest(
  path: "token" | "revoke",
  client: OAuthClient,
  params: Record<string, string>,
  fetchFn: CloudflareFetch = fetch
): Promise<unknown> {
  const basic = Buffer.from(
    encodeURIComponent(client.id) + ":" + encodeURIComponent(client.secret)
  ).toString("base64")
  let res: Response
  try {
    res = await fetchFn(`${OAUTH_BASE}/${path}`, {
      method: "POST",
      headers: {
        Accept: "application/json",
        Authorization: "Basic " + basic,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams(params).toString(),
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    })
  } catch {
    throw new CloudflareError("CF_UNAVAILABLE", 502)
  }
  const body = (await res.json().catch(() => null)) as {
    error?: unknown
  } | null
  if (res.ok) return body
  if (body?.error === "invalid_client")
    throw new CloudflareError("CF_OAUTH_CLIENT", 409)
  if (body?.error === "invalid_grant")
    throw new CloudflareError("CF_OAUTH_GRANT", 409)
  if (res.status === 429) throw new CloudflareError("CF_RATE_LIMIT", 429)
  throw res.status >= 500
    ? new CloudflareError("CF_UNAVAILABLE", 502)
    : new CloudflareError("CF_OAUTH_REJECTED", 409)
}

async function requestTokens(
  client: OAuthClient,
  params: Record<string, string>,
  fetchFn?: CloudflareFetch
): Promise<TokenSet> {
  const parsed = tokenAnswer.safeParse(
    await oauthRequest("token", client, params, fetchFn)
  )
  if (!parsed.success) throw new CloudflareError("CF_UNAVAILABLE", 502)
  const { access_token, refresh_token, expires_in, scope } = parsed.data
  return {
    accessToken: access_token,
    refreshToken: refresh_token ?? null,
    expiresAt: new Date(Date.now() + expires_in * 1000),
    scopes: scope === undefined ? null : scope.split(" ").filter(Boolean),
  }
}

export function exchangeCode(
  client: OAuthClient,
  code: string,
  verifier: string,
  fetchFn?: CloudflareFetch
) {
  return requestTokens(
    client,
    {
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      redirect_uri: cloudflareRedirectUri(),
    },
    fetchFn
  )
}

/** Revoking the refresh token also ends the access tokens it produced. */
export async function revokeToken(
  client: OAuthClient,
  token: string,
  fetchFn?: CloudflareFetch
) {
  await oauthRequest("revoke", client, { token }, fetchFn)
}

/**
 * Cloudflare has no endpoint that checks a client. It authenticates the client
 * before it looks at the code, so a made-up code tells wrong credentials
 * (invalid_client) from good ones (any other refusal).
 */
export async function verifyOAuthClient(
  client: OAuthClient,
  fetchFn?: CloudflareFetch
) {
  try {
    await exchangeCode(client, "ploydok-client-check", newVerifier(), fetchFn)
  } catch (error) {
    if (
      error instanceof CloudflareError &&
      ["CF_OAUTH_GRANT", "CF_OAUTH_REJECTED"].includes(error.code)
    )
      return
    throw error
  }
}

// ---------------------------------------------------------------------------
// Authorization request
// ---------------------------------------------------------------------------

export interface PendingAuthorization {
  userId: string
  sessionId: string
  orgId: string
  verifier: string
  scopes: string[]
}

/** Single-use store for the requests waiting for the user at Cloudflare. */
export interface AuthorizationStore {
  put(state: string, value: PendingAuthorization): Promise<void>
  take(state: string): Promise<PendingAuthorization | null>
}

let redis: ReturnType<typeof createRedis> | undefined
const sharedRedis = () => (redis ??= createRedis(env.REDIS_URL))
const stateKey = (state: string) =>
  "oauth:cloudflare:" + createHash("sha256").update(state).digest("hex")

export const redisAuthorizationStore: AuthorizationStore = {
  async put(state, value) {
    await sharedRedis().set(
      stateKey(state),
      JSON.stringify(value),
      "EX",
      STATE_TTL_SECONDS
    )
  },
  async take(state) {
    const value = await sharedRedis().getdel(stateKey(state))
    return value ? (JSON.parse(value) as PendingAuthorization) : null
  },
}

const newVerifier = () => randomBytes(32).toString("base64url")

export async function startAuthorization(
  client: Pick<OAuthClient, "id">,
  store: AuthorizationStore,
  request: { userId: string; sessionId: string; orgId: string },
  features: CloudflareFeature[],
  fetchFn?: CloudflareFetch
): Promise<string> {
  // DNS is the base of every other feature: zones are how we find hostnames.
  const scopes = [...new Set<CloudflareFeature>(["dns", ...features])].flatMap(
    (feature) => [...CLOUDFLARE_FEATURE_SCOPES[feature]]
  )
  const state = randomBytes(32).toString("base64url")
  const verifier = newVerifier()
  const redirectUri = cloudflareRedirectUri()
  await store.put(state, { ...request, verifier, scopes })
  const url = new URL(`${OAUTH_BASE}/auth`)
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: client.id,
    redirect_uri: redirectUri,
    scope: [...scopes, "offline_access"].join(" "),
    state,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
  }).toString()
  await assertAuthorizeAccepted(url.toString(), fetchFn)
  return url.toString()
}

// ---------------------------------------------------------------------------
// Grants
// ---------------------------------------------------------------------------

export async function encryptTokens(tokens: TokenSet) {
  const access = await encryptField(tokens.accessToken)
  const refresh = tokens.refreshToken
    ? await encryptField(tokens.refreshToken)
    : null
  return {
    access_token_enc: access.enc,
    access_token_nonce: access.nonce,
    expires_at: tokens.expiresAt,
    ...(refresh && {
      refresh_token_enc: refresh.enc,
      refresh_token_nonce: refresh.nonce,
    }),
    ...(tokens.scopes && { scopes: tokens.scopes }),
  }
}

export async function getGrant(db: Db, connectionId: string) {
  const [row] = await db
    .select()
    .from(cloudflare_oauth_grants)
    .where(eq(cloudflare_oauth_grants.connection_id, connectionId))
    .limit(1)
  return row ?? null
}

/** Tokens can only be refreshed by the client that issued them. */
export function grantStatus(
  grant: CloudflareOAuthGrantRow,
  clientId: string | null
) {
  return grant.status === "active" && grant.client_id === clientId
    ? ("active" as const)
    : ("expired" as const)
}

/**
 * Returns a valid access token. Refresh tokens are single use: the row lock
 * makes concurrent requests and workers wait for one renewal instead of
 * spending the same token twice, which would end the whole authorization.
 */
export async function grantAccessToken(
  db: Db,
  connectionId: string,
  options: { fetchFn?: CloudflareFetch | undefined; staleBefore?: Date } = {}
): Promise<string> {
  const isFresh = (grant: CloudflareOAuthGrantRow) =>
    grant.expires_at.getTime() > Date.now() + REFRESH_SKEW_MS &&
    !(options.staleBefore && grant.refreshed_at < options.staleBefore)
  const read = (grant: CloudflareOAuthGrantRow) =>
    decryptField(
      grant.access_token_enc as Buffer,
      grant.access_token_nonce as Buffer
    )

  const client = await getOAuthClient(db)
  const current = await getGrant(db, connectionId)
  if (!current) throw new CloudflareError("CF_CONNECT_FIRST", 409)
  if (!client || grantStatus(current, client.id) === "expired")
    throw new CloudflareError("CF_RECONNECT", 403)
  if (isFresh(current)) return read(current)

  const token = await db.transaction(async (tx) => {
    const where = eq(cloudflare_oauth_grants.connection_id, connectionId)
    const [grant] = await tx
      .select()
      .from(cloudflare_oauth_grants)
      .where(where)
      .limit(1)
      .for("update")
    if (!grant || grantStatus(grant, client.id) === "expired") return null
    if (isFresh(grant)) return read(grant)
    try {
      const tokens = await requestTokens(
        client,
        {
          grant_type: "refresh_token",
          refresh_token: await decryptField(
            grant.refresh_token_enc as Buffer,
            grant.refresh_token_nonce as Buffer
          ),
        },
        options.fetchFn
      )
      await tx
        .update(cloudflare_oauth_grants)
        .set({ ...(await encryptTokens(tokens)), refreshed_at: new Date() })
        .where(where)
      return tokens.accessToken
    } catch (error) {
      if (
        !(error instanceof CloudflareError) ||
        error.code !== "CF_OAUTH_GRANT"
      )
        throw error
      // Revoked or expired at Cloudflare. Returning commits the new status.
      await tx
        .update(cloudflare_oauth_grants)
        .set({ status: "expired" })
        .where(where)
      return null
    }
  })
  if (!token) throw new CloudflareError("CF_RECONNECT", 403)
  return token
}

/** Best effort: the local copy is deleted whatever Cloudflare answers. */
export async function revokeGrant(
  db: Db,
  grant: CloudflareOAuthGrantRow,
  fetchFn?: CloudflareFetch
): Promise<boolean> {
  if (grant.status === "expired") return true
  try {
    const client = await getOAuthClient(db)
    if (client?.id !== grant.client_id) return false
    const token = await decryptField(
      grant.refresh_token_enc as Buffer,
      grant.refresh_token_nonce as Buffer
    )
    await revokeToken(client, token, fetchFn)
    return true
  } catch {
    return false
  }
}
