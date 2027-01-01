// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { createHash } from "node:crypto"
import { Hono } from "hono"
import { eq, inArray } from "drizzle-orm"
import {
  apps,
  cloudflare_connections,
  cloudflare_oauth_client,
  cloudflare_oauth_grants,
  cloudflare_tunnels,
  domains,
  memberships,
  projects,
  users,
  type Db,
} from "@ploydok/db"
import type { AuthUser } from "../../src/auth/middleware"
import type { CloudflareFetch } from "../../src/cloudflare/client"
import { workspaceClient } from "../../src/cloudflare/connection"
import type {
  AuthorizationStore,
  PendingAuthorization,
} from "../../src/cloudflare/oauth"
import { getCaddyTlsOptionsForDomain } from "../../src/domains/caddy-tls"
import { cloudflareFixture } from "../helpers/cloudflare"
import { makeTestDb, TEST_PG_URL } from "../helpers/db-helpers"
import { refreshCloudflareGrants } from "../../src/worker/jobs/refresh-cloudflare-grants"
import { createCloudflareRouter, type CloudflareEnv } from "../../src/routes/cloudflare"
import { createCloudflareOAuthRouter } from "../../src/routes/cloudflare-oauth"
import { createStorageDestinationsRouter } from "../../src/routes/storage-destinations"

const DAY_MS = 24 * 60 * 60 * 1000

describe.skipIf(!TEST_PG_URL)("Cloudflare OAuth", () => {
  let db: Db
  let cf: ReturnType<typeof cloudflareFixture>
  let org: string
  let base: string
  let user: AuthUser
  let owner: AuthUser
  let member: AuthUser
  let router: Hono<CloudflareEnv>
  const client = { client_id: "client-0001", client_secret: "secret-0001" }

  // The authorization server: single-use codes and refresh tokens, like Hydra.
  let issued: number
  let live: Set<string>
  let grants: Array<URLSearchParams>
  let revoked: Array<string>
  let answer: { refresh?: boolean; scope?: string }
  let challenge: string
  let rejectRedirect = false
  const fetchFn: CloudflareFetch = async (target, init) => {
    const url = new URL(target instanceof Request ? target.url : target)
    if (
      url.origin === "https://dash.cloudflare.com" &&
      url.pathname === "/oauth2/auth"
    ) {
      const location = rejectRedirect
        ? "https://dash.cloudflare.com/oauth/error?error=invalid_request&error_description=redirect_uri"
        : "https://dash.cloudflare.com/login"
      return new Response(null, { status: 302, headers: { location } })
    }
    if (url.origin === "https://api.cloudflare.com") {
      const token = new Headers(init?.headers)
        .get("authorization")!
        .replace("Bearer ", "")
      if (token.startsWith("access-") && !live.has(token))
        return Response.json({ success: false }, { status: 401 })
      return cf.fetchFn(target, init)
    }
    const refuse = (error: string, status: number) =>
      Response.json({ error, error_description: "nope" }, { status })
    const basic = new Headers(init?.headers).get("authorization")!
    const expected = client.client_id + ":" + client.client_secret
    if (atob(basic.replace("Basic ", "")) !== expected)
      return refuse("invalid_client", 401)
    const form = new URLSearchParams(String(init?.body))
    if (url.pathname === "/oauth2/revoke") {
      revoked.push(form.get("token")!)
      live.clear()
      return new Response(null, { status: 200 })
    }
    if (form.get("grant_type") === "authorization_code") {
      const verifier = createHash("sha256").update(form.get("code_verifier")!)
      if (
        form.get("code") !== "good-code" ||
        verifier.digest("base64url") !== challenge
      )
        return refuse("invalid_grant", 400)
    } else if (!live.delete(form.get("refresh_token")!)) {
      live.clear()
      return refuse("invalid_grant", 400)
    }
    grants.push(form)
    const n = ++issued
    live.add("access-" + n).add("refresh-" + n)
    // Leaves time for a concurrent caller to reach the row lock.
    await Bun.sleep(50)
    return Response.json({
      access_token: "access-" + n,
      token_type: "bearer",
      expires_in: 3600,
      ...(answer.refresh === false ? {} : { refresh_token: "refresh-" + n }),
      ...(answer.scope === undefined ? {} : { scope: answer.scope }),
    })
  }

  const states = new Map<string, PendingAuthorization>()
  const store: AuthorizationStore = {
    put: async (state, value) => void states.set(state, value),
    take: async (state) => {
      const value = states.get(state) ?? null
      states.delete(state)
      return value
    },
  }

  async function send(method: string, url: string, body?: object) {
    const res = await router.request(url, {
      method,
      headers: { "content-type": "application/json" },
      ...(body && { body: JSON.stringify(body) }),
    })
    const text = await res.text()
    expect(text).not.toMatch(/access-\d|refresh-\d|secret-0001/)
    return { status: res.status, data: JSON.parse(text) }
  }
  const status = async () => (await send("GET", base + "/connection")).data
  async function start(features: string[] = ["cdn", "tunnels"]) {
    const { data } = await send("POST", base + "/connection/oauth", {
      features,
    })
    const url = new URL(data.url)
    challenge = url.searchParams.get("code_challenge")!
    return url
  }
  async function connect(features?: string[]) {
    const url = await start(features)
    return send("POST", "/cloudflare/oauth/complete", {
      state: url.searchParams.get("state"),
      code: "good-code",
    })
  }
  const grant = async () => {
    const [row] = await db
      .select({ grant: cloudflare_oauth_grants })
      .from(cloudflare_oauth_grants)
      .innerJoin(
        cloudflare_connections,
        eq(cloudflare_connections.id, cloudflare_oauth_grants.connection_id)
      )
      .where(eq(cloudflare_connections.org_id, org))
    return row?.grant
  }
  const age = (values: { expires_at?: Date; refreshed_at?: Date }) =>
    grant().then((row) =>
      db
        .update(cloudflare_oauth_grants)
        .set(values)
        .where(eq(cloudflare_oauth_grants.connection_id, row!.connection_id))
    )
  const expireAccess = () => age({ expires_at: new Date() })
  const call = async () =>
    (await workspaceClient(db, org, fetchFn)).client.listZones()

  beforeEach(async () => {
    ;({ db } = await makeTestDb())
    cf = cloudflareFixture()
    issued = 0
    live = new Set()
    grants = []
    revoked = []
    answer = {}
    rejectRedirect = false
    states.clear()
    org = "cfo-" + crypto.randomUUID().slice(0, 10)
    base = "/orgs/" + org + "/cloudflare"
    const identity = (role: string): AuthUser => ({
      id: role + org,
      display_name: role,
      email: role + org + "@invalid.test",
      session_id: "session-" + role,
    })
    owner = identity("owner")
    member = identity("member")
    user = owner
    const now = new Date()
    await db.insert(users).values(
      [owner, member].map((who) => ({
        id: who.id,
        email: who.email,
        display_name: who.display_name,
        is_instance_admin: who === owner,
        created_at: now,
        updated_at: now,
      }))
    )
    await db.insert(projects).values({
      id: org,
      name: org,
      slug: org,
      owner_id: owner.id,
      created_at: now,
    })
    await db.insert(memberships).values(
      (["owner", "member"] as const).map((role) => ({
        id: role + org,
        org_id: org,
        user_id: role + org,
        role,
        accepted_at: now,
      }))
    )
    router = new Hono<CloudflareEnv>()
    router.use("*", async (c, next) => {
      c.set("user", user)
      await next()
    })
    router.route("/orgs", createCloudflareRouter(db, { fetchFn, store }))
    router.route(
      "/cloudflare",
      createCloudflareOAuthRouter(db, { fetchFn, store })
    )
    expect((await send("PUT", "/cloudflare/oauth/client", client)).status).toBe(
      200
    )
  })

  afterEach(async () => {
    const row = await grant()
    if (row)
      await db
        .delete(cloudflare_tunnels)
        .where(eq(cloudflare_tunnels.connection_id, row.connection_id))
    await db.delete(projects).where(eq(projects.id, org))
    await db.delete(cloudflare_oauth_client)
    await db.delete(users).where(inArray(users.id, [owner.id, member.id]))
    await db.$client.end()
  })

  it("refuses to leave Ploydok when Cloudflare rejects the instance redirect URL", async () => {
    rejectRedirect = true
    const refused = await send("POST", base + "/connection/oauth", {
      features: ["cdn"],
    })
    expect(refused.status).toBe(409)
    expect(refused.data.error).toMatchObject({
      code: "CF_OAUTH_REDIRECT",
      redirectUri: "http://localhost:5173/cloudflare/callback",
    })
  })

  it("asks only for the chosen features and stores the tokens encrypted", async () => {
    const url = await start(["cdn"])
    expect(url.origin + url.pathname).toBe(
      "https://dash.cloudflare.com/oauth2/auth"
    )
    expect(url.searchParams.get("code_challenge_method")).toBe("S256")
    expect(url.searchParams.get("scope")!.split(" ").sort()).toEqual([
      "account-rule-lists.write",
      "account-rulesets.write",
      "cache-settings.write",
      "cache.purge",
      "dns.write",
      "offline_access",
      "zone.read",
    ])
    expect((await connect(["cdn"])).data).toEqual({ orgSlug: org, error: null })
    expect(await status()).toMatchObject({
      connected: true,
      method: "oauth",
      accountId: cf.accountId,
      hasApiToken: false,
      oauth: {
        status: "active",
        features: ["dns", "cdn"],
        grantedBy: "owner",
      },
    })
    const row = (await grant())!
    for (const value of [row.access_token_enc, row.refresh_token_enc])
      expect((value as Buffer).toString("latin1")).not.toMatch(/access|refresh/)
    expect(await call()).toHaveLength(1)
  })

  it("reports the features Cloudflare really granted", async () => {
    answer.scope = "zone.read dns.write offline_access"
    await connect(["cdn", "tunnels"])
    expect((await status()).oauth.features).toEqual(["dns"])
  })

  it("keeps the R2 access while a key created with it exists", async () => {
    await connect(["r2"])
    const router = new Hono<CloudflareEnv>()
    router.use("*", async (c, next) => {
      c.set("user", owner)
      await next()
    })
    router.route(
      "/orgs",
      createStorageDestinationsRouter(db, {
        fetchFn,
        waitForKey: async () => undefined,
      })
    )
    const created = await router.request(
      `/orgs/${org}/storage-destinations/cloudflare-r2`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: crypto.randomUUID(),
          name: "R2",
          accountId: cf.accountId,
          jurisdiction: "default",
          bucket: "nightly",
          createBucket: true,
        }),
      }
    )
    expect(created.status).toBe(201)
    expect((await connect(["cdn"])).data.error).toBe("CF_IN_USE")
    expect((await status()).oauth.features).toEqual(["dns", "r2"])
  })

  it("accepts a state once, from the session that started it", async () => {
    const state = (await start()).searchParams.get("state")
    const finish = (value: string | null) =>
      send("POST", "/cloudflare/oauth/complete", {
        state: value,
        code: "good-code",
      })
    user = { ...owner, session_id: "another-session" }
    expect((await finish(state)).data.error.code).toBe("CF_OAUTH_STATE")
    user = owner
    // The failed attempt consumed it.
    expect((await finish(state)).status).toBe(400)
    const denied = (await start()).searchParams.get("state")
    expect(
      (await send("POST", "/cloudflare/oauth/complete", { state: denied })).data
    ).toEqual({ orgSlug: org, error: "CF_OAUTH_DENIED" })
    expect(await grant()).toBeUndefined()
    user = member
    expect(
      (await send("POST", base + "/connection/oauth", { features: [] })).status
    ).toBe(403)
  })

  it("renews once for concurrent callers and stores the new refresh token", async () => {
    await connect()
    await expireAccess()
    const answers = await Promise.all([call(), call(), call()])
    expect(answers.map((zones) => zones.length)).toEqual([1, 1, 1])
    expect(grants.map((form) => form.get("grant_type"))).toEqual([
      "authorization_code",
      "refresh_token",
    ])
    await expireAccess()
    await call()
    expect(grants.at(-1)!.get("refresh_token")).toBe("refresh-2")
  })

  it("asks to reconnect once Cloudflare ends the authorization", async () => {
    await connect()
    live.clear()
    await expireAccess()
    const refused = await send("GET", base + "/zones")
    expect(refused.status).toBe(403)
    expect(refused.data.error.code).toBe("CF_RECONNECT")
    expect((await status()).oauth.status).toBe("expired")
    await connect()
    expect((await status()).oauth.status).toBe("active")
  })

  it("keeps the grant when Cloudflare is only unreachable", async () => {
    await connect()
    await expireAccess()
    await expect(
      workspaceClient(db, org, () => Promise.reject(new Error("offline")))
    ).rejects.toThrow("CF_UNAVAILABLE")
    expect((await status()).oauth.status).toBe("active")
    expect(await call()).toHaveLength(1)
  })

  it("revokes an authorization it cannot use", async () => {
    answer.refresh = false
    expect((await connect()).data.error).toBe("CF_OAUTH_NO_REFRESH")
    expect(revoked).toEqual(["access-1"])
    expect((await status()).connected).toBeFalse()
  })

  it("never gives the OAuth token to Caddy and protects the DNS-01 token", async () => {
    const appId = "app-" + org
    const now = new Date()
    await db.insert(apps).values({
      id: appId,
      project_id: org,
      name: appId,
      slug: appId,
      created_at: now,
      updated_at: now,
    })
    await db.insert(domains).values({
      id: "domain-" + org,
      app_id: appId,
      hostname: "*." + org + "." + cf.zone.name,
      tls_mode: "dns01",
      dns01_provider: "cloudflare",
    })
    const dns01 = () =>
      getCaddyTlsOptionsForDomain(db, appId, "dns01", "cloudflare")
    await connect()
    await expect(dns01()).rejects.toThrow("workspace API token")
    const token = "dns-only-token-0000000000"
    expect(
      (await send("PUT", base + "/connection", { api_token: token })).status
    ).toBe(200)
    expect((await dns01()).providerConfig).toEqual({ api_token: token })
    expect(await status()).toMatchObject({ method: "oauth", hasApiToken: true })
    const kept = await send("DELETE", base + "/connection/token")
    expect(kept.data.error.code).toBe("CF_IN_USE")
    expect((await send("DELETE", base + "/connection/oauth")).status).toBe(200)
    expect(revoked).toEqual(["refresh-1"])
    expect(await status()).toMatchObject({ method: "token", oauth: null })
  })

  it("refuses to disconnect while a tunnel depends on it, then revokes", async () => {
    await connect()
    const id = "tunnel-" + org
    await db.insert(cloudflare_tunnels).values({
      id,
      connection_id: (await grant())!.connection_id,
      account_id: cf.accountId,
      name: id,
    })
    expect((await send("DELETE", base + "/connection")).status).toBe(409)
    expect(revoked).toEqual([])
    await db.delete(cloudflare_tunnels).where(eq(cloudflare_tunnels.id, id))
    expect((await send("DELETE", base + "/connection")).data).toEqual({
      ok: true,
    })
    expect(revoked).toEqual(["refresh-1"])
    expect((await status()).connected).toBeFalse()
  })

  it("checks the OAuth client before saving it and only for administrators", async () => {
    const wrong = { ...client, client_secret: "another-secret" }
    const refused = await send("PUT", "/cloudflare/oauth/client", wrong)
    expect(refused.data.error.code).toBe("CF_OAUTH_CLIENT")
    user = member
    expect((await send("PUT", "/cloudflare/oauth/client", client)).status).toBe(
      403
    )
    expect((await send("GET", "/cloudflare/oauth/client")).status).toBe(403)
    user = owner
    expect((await send("GET", "/cloudflare/oauth/client")).data).toMatchObject({
      configured: true,
      clientId: client.client_id,
    })
    expect((await status()).client).toEqual({
      configured: true,
      canManage: true,
      redirectUri: "http://localhost:5173/cloudflare/callback",
    })
    await connect()
    // Tokens can only be renewed by the client that issued them.
    await send("DELETE", "/cloudflare/oauth/client")
    expect((await status()).oauth.status).toBe("expired")
  })

  it("renews idle grants once a day", async () => {
    await connect()
    expect(await refreshCloudflareGrants(db, fetchFn)).toEqual({
      refreshed: 0,
      failed: 0,
    })
    await age({ refreshed_at: new Date(Date.now() - 2 * DAY_MS) })
    expect((await refreshCloudflareGrants(db, fetchFn)).refreshed).toBe(1)
    expect((await refreshCloudflareGrants(db, fetchFn)).refreshed).toBe(0)
  })
})
