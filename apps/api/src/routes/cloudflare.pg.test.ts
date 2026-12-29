// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { randomBytes } from "node:crypto"
import { Hono } from "hono"
import { eq, inArray } from "drizzle-orm"
import {
  apps,
  projects,
  users,
  memberships,
  cloudflare_tunnels,
  cloudflare_connections,
  cloudflare_tunnel_routes,
  domains,
  secrets,
  type Db,
} from "@ploydok/db"
import { createCloudflareRouter, type CloudflareEnv } from "./cloudflare"
import { createCdnRouter } from "./apps-cdn"
import { purgeCloudflareForApp } from "../cloudflare/purge"
import {
  getCaddyTlsOptionsForDomain,
  resolveCertificateValidation,
} from "../domains/caddy-tls"
import { listDomainAccess } from "../domains/access"
import { makeTestDb, TEST_PG_URL } from "../test/db-helpers"
import { cloudflareFixture } from "../test/cloudflare"
import type { AuthUser } from "../auth/middleware"
import type { CloudflareFetch } from "../cloudflare/client"

describe.skipIf(!TEST_PG_URL)("Cloudflare workspace integration", () => {
  let db: Db
  let cf: ReturnType<typeof cloudflareFixture>
  let user: AuthUser
  let owner: AuthUser
  let member: AuthUser
  let org: string
  let base: string
  let cdn: string
  let appId: string
  let router: Hono<CloudflareEnv>
  let token: string
  let installCalls: number
  let routeHost: string
  // Overrides one Cloudflare answer; null falls through to the fixture.
  let intercept: (
    path: string,
    method: string,
    forward: () => Promise<Response>
  ) => Promise<Response> | null
  const fetchFn: CloudflareFetch = (target, init) => {
    const forward = () => cf.fetchFn(target, init)
    const path = new URL(target instanceof Request ? target.url : target)
      .pathname
    return intercept(path, init?.method ?? "GET", forward) ?? forward()
  }
  const refuse = async () =>
    Response.json({ success: false, result: null }, { status: 403 })

  async function send(method: string, url: string, body?: object) {
    const res = await router.request(url, {
      method,
      headers: { "content-type": "application/json" },
      ...(body && { body: JSON.stringify(body) }),
    })
    const text = await res.text()
    expect(text.includes(token)).toBeFalse()
    return { status: res.status, data: JSON.parse(text) }
  }
  async function connect() {
    const result = await send("PUT", base + "/connection", { api_token: token })
    expect(result.status).toBe(200)
  }
  const input = () => ({
    zone_id: cf.zone.id,
    hostname: "app.example.test",
    origin: "192.0.2.10",
  })

  beforeEach(async () => {
    ;({ db } = await makeTestDb())
    cf = cloudflareFixture()
    token = randomBytes(24).toString("hex")
    org = "cf-" + crypto.randomUUID().slice(0, 10)
    appId = "app-" + org
    base = "/orgs/" + org + "/cloudflare"
    cdn = "/apps/" + appId + "/cdn"
    const identity = (role: string) => ({
      id: role + org,
      display_name: role,
      email: role + org + "@invalid.test",
      session_id: "s",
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
        created_at: now,
        updated_at: now,
      }))
    )
    await db
      .insert(projects)
      .values({
        id: org,
        name: org,
        slug: org,
        owner_id: owner.id,
        created_at: now,
      })
    await db.insert(memberships).values([
      {
        id: owner.id,
        org_id: org,
        user_id: owner.id,
        role: "owner",
        accepted_at: now,
      },
      {
        id: member.id,
        org_id: org,
        user_id: member.id,
        role: "member",
        accepted_at: now,
      },
    ])
    await db.insert(apps).values({
      id: appId,
      project_id: org,
      name: appId,
      slug: appId,
      created_at: now,
      updated_at: now,
    })
    installCalls = 0
    routeHost = "app.localhost"
    intercept = () => null
    router = new Hono<CloudflareEnv>()
    router.use("*", async (c, next) => {
      c.set("user", user)
      await next()
    })
    router.route(
      "/orgs",
      createCloudflareRouter(db, {
        fetchFn,
        runtime: {
          routeHost: async () => routeHost,
          origin: async () => "http://caddy:8181",
          install: async () => {
            installCalls++
            throw new Error("offline")
          },
          action: async () => {
            throw new Error("unexpected connector action")
          },
        },
      })
    )
    router.route("/apps", createCdnRouter(db, { cloudflareFetch: fetchFn }))
  })

  afterEach(async () => {
    const credentials = await db
      .select()
      .from(cloudflare_connections)
      .where(eq(cloudflare_connections.org_id, org))
    for (const connection of credentials) {
      await db
        .delete(cloudflare_tunnels)
        .where(eq(cloudflare_tunnels.connection_id, connection.id))
    }
    await db.delete(projects).where(eq(projects.id, org))
    await db.delete(users).where(inArray(users.id, [owner.id, member.id]))
    await db.$client.end()
  })

  it("only lets owners with the management scope inspect or change the integration", async () => {
    user = member
    expect((await send("GET", base + "/connection")).status).toBe(403)
    expect((await send("PUT", cdn + "/cloudflare", input())).status).toBe(404)
    user = { ...owner, token_scopes: ["apps:read"] }
    expect(
      (await send("POST", base + "/connection", { api_token: token })).status
    ).toBe(403)
    expect((await send("POST", cdn + "/cloudflare/purge")).status).toBe(403)
    expect(cf.calls).toHaveLength(0)
  })

  it("validates without saving and keeps the previous encrypted connection on a failed replacement", async () => {
    expect(
      (await send("POST", base + "/connection", { api_token: token })).data
        .zones[0].name
    ).toBe(cf.zone.name)
    expect((await send("GET", base + "/connection")).data.connected).toBeFalse()
    await connect()
    cf.behavior.rejectToken = true
    expect(
      (
        await send("PUT", base + "/connection", {
          api_token: randomBytes(24).toString("hex"),
        })
      ).status
    ).toBe(403)
    const tls = await getCaddyTlsOptionsForDomain(
      db,
      appId,
      "dns01",
      "cloudflare"
    )
    expect(tls?.providerConfig?.api_token === token).toBeTrue()
    expect(tls?.providerConfig).not.toHaveProperty("zone_id")
    expect((await send("DELETE", base + "/connection")).status).toBe(200)
  })

  it("picks DNS-01 only for hostnames in a connected zone", async () => {
    const resolve = (hostname: string) =>
      resolveCertificateValidation(db, appId, hostname, fetchFn)
    const http01 = { tls_mode: "http01", dns01_provider: null } as const
    const dns01 = { tls_mode: "dns01", dns01_provider: "cloudflare" } as const
    expect(await resolve("app.example.test")).toEqual(http01)
    expect(await resolve("*.example.test")).toBeNull()
    await connect()
    expect(await resolve("app.example.test")).toEqual(dns01)
    expect(await resolve("*.example.test")).toEqual(dns01)
    expect(await resolve("app.another.test")).toEqual(http01)
    expect(await resolve("*.another.test")).toBeNull()
    // An unsupported provider must fail instead of falling back to HTTP-01.
    await expect(
      getCaddyTlsOptionsForDomain(db, appId, "dns01", "route53")
    ).rejects.toThrow("not supported")
    // Records of a zone that is not delegated yet are not public.
    cf.zone.status = "pending"
    expect(await resolve("app.example.test")).toEqual(http01)
  })

  it("lists how the hostnames of an app are reached", async () => {
    await connect()
    const [connection] = await db
      .select()
      .from(cloudflare_connections)
      .where(eq(cloudflare_connections.org_id, org))
    const id = "tunnel-" + org
    await db.insert(cloudflare_tunnels).values({
      id,
      connection_id: connection!.id,
      account_id: cf.accountId,
      name: id,
    })
    const hostname = org + ".example.test"
    await db.insert(cloudflare_tunnel_routes).values({
      hostname,
      tunnel_id: id,
      app_id: appId,
      zone_id: cf.zone.id,
      origin_host: "app.localhost",
      status: "configured",
    })
    expect(
      await listDomainAccess(db, appId, ["a.test"], async () => "cloudflare")
    ).toEqual([
      { hostname: "a.test", access: "cloudflare" },
      { hostname, access: "tunnel" },
    ])
  })

  it("scopes record edits to the selected zone and checks the version on deletion", async () => {
    await connect()
    const path = base + "/zones/" + cf.zone.id + "/records"
    const record = {
      type: "A",
      name: "test.example.test",
      content: "192.0.2.4",
    }
    expect(
      (await send("POST", path, { ...record, name: "another.test" })).status
    ).toBe(400)
    expect((await send("POST", path, record)).status).toBe(201)
    const [item] = (await send("GET", path)).data.records
    const check = { confirm: item.name, modified_on: item.modified_on }
    const url = path + "/" + item.id
    expect(
      (
        await send("PATCH", url, {
          ...check,
          record: { ...record, type: "TXT" },
        })
      ).status
    ).toBe(409)
    expect(
      (await send("DELETE", url, { ...check, modified_on: "outdated" })).status
    ).toBe(409)
    expect((await send("DELETE", url, check)).status).toBe(200)
    expect(cf.records.size).toBe(0)
  })

  it("refuses a short Free TTL and a pre-existing, unrelated DNS target before writing", async () => {
    await connect()
    expect(
      (await send("PUT", cdn + "/cloudflare", { ...input(), cache_ttl_s: 300 }))
        .status
    ).toBe(400)
    expect(
      (await send("PUT", cdn + "/cloudflare", { ...input(), cache_paths: [] }))
        .status
    ).toBe(400)
    cf.records.set("other", {
      id: "other",
      name: input().hostname,
      type: "TXT",
      ttl: 60,
      content: "unrelated",
      proxied: false,
      modified_on: "v1",
    })
    expect(
      (
        await send("PUT", cdn + "/cloudflare", {
          ...input(),
          origin: "another.example.test",
        })
      ).status
    ).toBe(409)
    expect(cf.records.get("other")?.content).toBe("unrelated")
    expect(cf.rules).toHaveLength(0)
    expect((await send("GET", cdn)).data.mode).toBe("off")
  })

  it("reconciles an existing ruleset, stores the rule ID and stops both purge paths when disabled", async () => {
    await connect()
    const foreign = {
      id: "other",
      ref: "other",
      enabled: true,
      expression: "false",
    }
    cf.rules.push(foreign)
    const preview = await send("POST", cdn + "/cloudflare/preview", input())
    expect(preview.data.action).toBe("create")
    expect(cf.records.size).toBe(0)
    const configured = await send("PUT", cdn + "/cloudflare", input())
    expect(configured.data.ready).toBeTrue()
    expect(configured.data.cache_ttl_s).toBe(7200)
    expect(configured.data.cache_paths).toEqual(["/assets/*"])
    expect(cf.rules).toHaveLength(2)
    const synchronized = await send("POST", cdn + "/cloudflare/sync")
    expect(synchronized.data.cloudflare.ruleset_rule_id).toBe(cf.rules[1]!.id)
    expect(cf.rules).toHaveLength(2)
    expect(cf.records.size).toBe(1)
    expect((await send("DELETE", base + "/connection")).status).toBe(409)
    expect((await send("POST", cdn + "/cloudflare/purge")).status).toBe(200)
    expect(
      (await send("GET", cdn + "/cloudflare")).data.last_purged_at
    ).toBeTruthy()
    expect((await send("PUT", cdn, { mode: "off" })).status).toBe(200)
    expect(cf.rules[0]).toEqual(foreign)
    expect(cf.rules[1]!.enabled).toBeFalse()
    expect((await send("POST", cdn + "/cloudflare/purge")).status).toBe(409)
    expect(
      await purgeCloudflareForApp(db, appId, { fetchFn: cf.fetchFn })
    ).toBeFalse()
    expect(cf.calls.filter((c) => c.endsWith("/purge_cache"))).toHaveLength(1)
    expect(cf.records.size).toBe(1)
  })

  it("persists the failed step, never touches DNS after a rule rejection, resumes DNS alone", async () => {
    await connect()
    cf.behavior.rejectCache = true
    const blocked = await send("PUT", cdn + "/cloudflare", input())
    expect(blocked.status).toBe(202)
    expect(blocked.data.cloudflare.sync_step).toBe("cache")
    expect((await send("GET", cdn)).data.ready).toBeFalse()
    expect(cf.records.size).toBe(0)
    cf.behavior.rejectCache = false
    cf.behavior.rejectDns = true
    const partial = await send("POST", cdn + "/cloudflare/sync")
    expect(partial.status).toBe(202)
    expect(partial.data.cloudflare.sync_step).toBe("dns")
    expect(cf.rules).toHaveLength(1)
    cf.behavior.rejectDns = false
    cf.calls.length = 0
    const recovered = await send("POST", cdn + "/cloudflare/sync")
    expect(recovered.data.ready).toBeTrue()
    expect(cf.calls.some((call) => call.includes("rulesets"))).toBeFalse()
    expect(cf.records.size).toBe(1)
    cf.behavior.rejectPurge = true
    expect((await send("POST", cdn + "/cloudflare/purge")).status).toBe(403)
    expect((await send("GET", cdn + "/cloudflare")).data.last_purge_error).toBe(
      "CF_PERMISSION"
    )
  })

  it("creates a remote-only tunnel and a protected route, preserves a DNS record unless deletion is explicit", async () => {
    await connect()
    const result = await send("POST", base + "/tunnels", {
      name: "demo",
      accountId: cf.accountId,
    })
    expect(result.status).toBe(201)
    expect(installCalls).toBe(0)
    const id = result.data.id as string
    const path = base + "/tunnels/" + id
    const route = {
      zoneId: cf.zone.id,
      hostname: "private.example.test",
      appId,
      requireAccess: true,
    }
    expect((await send("PUT", path + "/routes", route)).status).toBe(409)
    await db
      .update(apps)
      .set({ status: "running", domain: "app.localhost" })
      .where(eq(apps.id, appId))
    expect(
      (
        await send("PUT", path + "/routes", {
          ...route,
          hostname: "public.example.test",
        })
      ).status
    ).toBe(409)
    expect((await send("PUT", path + "/routes", route)).status).toBe(200)
    expect(
      cf.configs.get(id)?.ingress[0]?.originRequest?.access?.required
    ).toBeTrue()
    expect(cf.configs.get(id)?.ingress.at(-1)?.service).toBe("http_status:404")
    expect(cf.records.size).toBe(1)
    expect((await send("DELETE", path, { confirm: "demo" })).status).toBe(409)
    const listing = await send(
      "GET",
      base + "/tunnels?accountId=" + cf.accountId
    )
    expect(listing.data.tunnels[0].routes[0]).toMatchObject({
      requireAccess: true,
      originStatus: "ready",
    })
    expect(
      (await send("PUT", path + "/routes", { ...route, requireAccess: false }))
        .status
    ).toBe(409)
    expect(
      (
        await send("PUT", path + "/routes", {
          ...route,
          previousOrigin: "app.localhost",
        })
      ).status
    ).toBe(200)
    expect(
      (
        await send("DELETE", path + "/routes/" + route.hostname, {
          confirm: route.hostname,
        })
      ).status
    ).toBe(200)
    expect(cf.records.size).toBe(1)
    expect((await send("DELETE", path, { confirm: "different" })).status).toBe(
      409
    )
    expect((await send("DELETE", path, { confirm: "demo" })).status).toBe(200)
    expect(cf.tunnels.size).toBe(0)
  })

  it("keeps a failed connector install visible and does not change unmanaged tunnels", async () => {
    await connect()
    const foreign = {
      id: crypto.randomUUID(),
      name: "outside",
      status: "inactive" as const,
    }
    cf.tunnels.set(foreign.id, foreign)
    const result = await send("POST", base + "/tunnels", {
      name: "qa",
      accountId: cf.accountId,
      install: true,
    })
    expect(result.status).toBe(202)
    expect(result.data.warning).toBe("CF_INSTALL")
    expect(installCalls).toBe(1)
    const listing = await send(
      "GET",
      base + "/tunnels?accountId=" + cf.accountId
    )
    expect(listing.data.tunnels).toHaveLength(2)
    expect(listing.data.tunnels[0].managed).toBeFalse()
    expect(listing.data.tunnels[1].managed).toBeTrue()
    expect(
      (
        await send("DELETE", base + "/tunnels/" + foreign.id, {
          confirm: foreign.name,
        })
      ).status
    ).toBe(404)
    expect(cf.tunnels.has(foreign.id)).toBeTrue()
  })

  it("keeps a connection that renews DNS-01 certificates", async () => {
    await connect()
    const now = new Date()
    await db.insert(domains).values({
      id: "domain-" + org,
      app_id: appId,
      hostname: "*." + org + "." + cf.zone.name,
      tls_mode: "dns01",
      dns01_provider: "cloudflare",
    })
    const rotate = () =>
      send("PUT", base + "/connection", { api_token: token })
    const blocked = await send("DELETE", base + "/connection")
    expect(blocked.status).toBe(409)
    expect(blocked.data.error.code).toBe("CF_IN_USE")
    expect((await rotate()).status).toBe(200)
    intercept = (path) =>
      path.endsWith("/zones")
        ? Promise.resolve(
            Response.json({
              success: true,
              result: [{ ...cf.zone, id: "c".repeat(32), name: "other.test" }],
            })
          )
        : null
    expect((await rotate()).data.error?.code).toBe("CF_IN_USE")
    intercept = () => null
    await db.insert(secrets).values({
      id: "secret-" + org,
      app_id: appId,
      scope: "shared",
      phase: "runtime",
      key: "CLOUDFLARE_API_TOKEN",
      value_ciphertext: Buffer.from("x"),
      nonce: Buffer.from("x"),
      created_at: now,
    })
    expect((await send("DELETE", base + "/connection")).status).toBe(200)
  })

  it("disables the CDN locally only on request and only when Cloudflare refuses access", async () => {
    await connect()
    expect((await send("PUT", cdn + "/cloudflare", input())).status).toBe(200)
    const off = { mode: "off", disable_locally: true }
    intercept = (path) =>
      path.includes("/rulesets") ? Promise.reject(new Error("offline")) : null
    expect((await send("PUT", cdn, off)).status).toBe(502)
    intercept = (path) => (path.includes("/rulesets") ? refuse() : null)
    expect((await send("PUT", cdn, { mode: "off" })).status).toBe(403)
    expect((await send("GET", cdn)).data.mode).toBe("external")
    const forced = await send("PUT", cdn, off)
    expect(forced.status).toBe(200)
    expect(forced.data).toMatchObject({
      mode: "off",
      remote_rule_may_remain: true,
    })
    expect((await send("GET", cdn + "/cloudflare")).data).toMatchObject({
      status: "disabled",
      last_sync_error: "CF_PERMISSION",
    })
    expect(cf.rules[0]!.enabled).toBeTrue()
  })

  it("recovers a tunnel route after a lost response without taking a foreign route", async () => {
    await connect()
    const id = (
      await send("POST", base + "/tunnels", {
        name: "demo",
        accountId: cf.accountId,
      })
    ).data.id as string
    const path = base + "/tunnels/" + id + "/routes"
    const hostname = org + ".example.test"
    const rename = async (domain: string) => {
      routeHost = domain
      await db
        .update(apps)
        .set({ status: "running", domain })
        .where(eq(apps.id, appId))
    }
    const save = (previousOrigin?: string) =>
      send("PUT", path, {
        zoneId: cf.zone.id,
        hostname,
        appId,
        requireAccess: false,
        ...(previousOrigin && { previousOrigin }),
      })
    const remove = () =>
      send("DELETE", path + "/" + hostname, { confirm: hostname })
    const loseResponse = async (previousOrigin: string) => {
      intercept = (url, method, forward) =>
        method === "PUT" && url.endsWith("/configurations")
          ? forward().then(() => Promise.reject(new Error("lost")))
          : null
      expect((await save(previousOrigin)).status).toBe(502)
      intercept = () => null
    }
    const header = () => cf.configs.get(id)!.ingress[0]!.originRequest!
    const first = org + "-1.localhost"
    const second = org + "-2.localhost"
    const third = org + "-3.localhost"
    await rename(first)
    expect((await save()).status).toBe(200)

    await rename(second)
    await loseResponse(first)
    expect(header().httpHostHeader).toBe(second)
    expect((await save(first)).status).toBe(200)

    await rename(third)
    await loseResponse(second)
    // The state left when the API dies right after Cloudflare applied it.
    await db
      .update(cloudflare_tunnel_routes)
      .set({ status: "pending" })
      .where(eq(cloudflare_tunnel_routes.hostname, hostname))
    header().httpHostHeader = "foreign.localhost"
    expect((await save(second)).status).toBe(409)
    expect((await remove()).status).toBe(409)
    header().httpHostHeader = third
    expect((await remove()).status).toBe(200)
    expect(cf.configs.get(id)!.ingress).toEqual([
      { service: "http_status:404" },
    ])
  })
})
