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
  services,
  type Db,
  totp_secrets,
} from "@ploydok/db"
import { listServicesForProject } from "@ploydok/db/queries"
import { removeAppFromCloudflare } from "../../src/cloudflare/cleanup"
import { createDomainRecords } from "../../src/cloudflare/domain-records"
import { tunnelPublisher } from "../../src/cloudflare/publications"
import type { TunnelRuntime } from "../../src/cloudflare/runtime"
import { publishTunnelHosts } from "../../src/cloudflare/tunnel-hosts"
import {
  createCloudflareRouter,
  type CloudflareEnv,
} from "../../src/routes/cloudflare"
import { createCdnRouter } from "../../src/routes/apps-cdn"
import { createAppsDomainsRouter } from "../../src/routes/apps-domains"
import { purgeCloudflareForApp } from "../../src/cloudflare/purge"
import {
  getCaddyTlsOptionsForDomain,
  resolveCertificateValidation,
} from "../../src/domains/caddy-tls"
import { listDomainAccess } from "../../src/domains/access"
import { makeTestDb, TEST_PG_URL } from "../helpers/db-helpers"
import { cloudflareFixture } from "../helpers/cloudflare"
import type { AuthUser } from "../../src/auth/middleware"
import type { CloudflareFetch } from "../../src/cloudflare/client"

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
  // What Caddy serves to tunnels, by app.
  let served: Record<string, string[]>
  let dropped: string[]
  let runConnector: boolean
  let failConnectorDelete: boolean
  let installHold: Promise<void> | null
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
    await db.insert(projects).values({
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
    await db.insert(domains).values({
      id: "site-" + org,
      app_id: appId,
      hostname: "app.example.test",
      verify_token: "proof",
      created_at: now,
      updated_at: now,
    })
    installCalls = 0
    routeHost = "app.localhost"
    served = {}
    dropped = []
    runConnector = false
    failConnectorDelete = false
    installHold = null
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
          origin: async () => "http://caddy:8088",
          tunnelHosts: async (id) => served[id] ?? [],
          publish: (id) =>
            publishTunnelHosts(
              db,
              {
                setTunnelHosts: async (app, hosts) =>
                  void (served[app] = hosts),
              },
              id
            ),
          dropDomain: async (id) => void dropped.push(id),
          waitForDns: async (hostname) => {
            // The name must exist at Cloudflare before anybody hears about it.
            const known = [...cf.records.values()].some(
              (r) => r.name === hostname
            )
            for (const tunnel of cf.tunnels.values()) tunnel.status = "healthy"
            return known
          },
          install: async (project, _user, name) => {
            installCalls++
            if (installHold) await installHold
            if (!runConnector) throw new Error("offline")
            const id = "svc-" + crypto.randomUUID()
            await db.insert(services).values({
              id,
              project_id: project,
              name,
              slug: id,
              status: "running",
              template_id: "cloudflared",
              compose_raw: "",
            })
            return id
          },
          action: async (_user, serviceId, op) => {
            if (op !== "delete") throw new Error("unexpected connector action")
            if (failConnectorDelete) throw new Error("connector delete failed")
            await db.delete(services).where(eq(services.id, serviceId))
          },
        },
      })
    )
    router.route("/apps", createCdnRouter(db, { cloudflareFetch: fetchFn }))
    router.route("/apps", createAppsDomainsRouter(db, fetchFn))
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
      { hostname, access: "tunnel", tunnel: "configured" },
    ])
    // A lookup during the publication would poison the resolver's cache.
    await db
      .update(cloudflare_tunnel_routes)
      .set({ status: "pending" })
      .where(eq(cloudflare_tunnel_routes.hostname, hostname))
    const asked: string[] = []
    await listDomainAccess(db, appId, ["a.test"], async (name) => {
      asked.push(name)
      return "unknown"
    })
    expect(asked).toEqual(["a.test"])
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

  it("refuses a hostname the app does not answer and finds the tunnel origin itself", async () => {
    await connect()
    const put = (body: object) =>
      send("PUT", cdn + "/cloudflare", { zone_id: cf.zone.id, ...body })
    const stray = await put({
      hostname: "typo.example.test",
      origin: "192.0.2.10",
    })
    expect(stray.data.error.code).toBe("CF_HOST_NOT_ATTACHED")
    expect((await put({ hostname: "app.example.test" })).data.error.code).toBe(
      "CF_ORIGIN_REQUIRED"
    )
    expect(cf.rules).toHaveLength(0)

    await db
      .update(apps)
      .set({ status: "running", domain: routeHost })
      .where(eq(apps.id, appId))
    runConnector = true
    const hostname = org + ".example.test"
    expect(
      (await send("POST", base + "/publications", { hostname, appId })).status
    ).toBe(200)
    const before = [...cf.records.values()]
    const cached = await put({ hostname })
    expect(cached.data.cloudflare.origin).toEndWith(".cfargotunnel.com")
    expect(cf.rules).toHaveLength(1)
    // The tunnel keeps its record: the CDN neither rewrites nor claims it.
    expect([...cf.records.values()]).toEqual(before)
    expect(cached.data.cloudflare.dns_record_id).toBeNull()
  })

  it("removes the CDN with the tunnel hostname, only once confirmed", async () => {
    await connect()
    runConnector = true
    await db
      .update(apps)
      .set({ status: "running", domain: routeHost })
      .where(eq(apps.id, appId))
    const hostname = org + ".example.test"
    await send("POST", base + "/publications", { hostname, appId })
    await send("PUT", cdn + "/cloudflare", {
      zone_id: cf.zone.id,
      hostname,
      headers: { "X-Demo": "1" },
    })
    expect(cf.rules).toHaveLength(1)
    expect(await listDomainAccess(db, appId, [])).toContainEqual({
      hostname,
      access: "tunnel",
      tunnel: "configured",
      cdn: true,
    })

    const url = base + "/publications/" + hostname
    const refused = await send("DELETE", url)
    expect(refused.status).toBe(409)
    expect(refused.data.error.code).toBe("CF_CDN_ATTACHED")
    expect(cf.rules).toHaveLength(1)
    expect(served[appId]).toEqual([hostname])

    // Cloudflare refuses the rule: the address must survive for a retry.
    intercept = (path, method) =>
      method === "DELETE" && path.includes("/rules/") ? refuse() : null
    expect((await send("DELETE", url + "?remove_cdn=true")).status).toBe(403)
    expect(served[appId]).toEqual([hostname])
    expect((await send("GET", cdn + "/cloudflare")).data).toMatchObject({
      status: "failed",
      last_sync_error: "CF_PERMISSION",
    })

    intercept = () => null
    expect((await send("DELETE", url + "?remove_cdn=true")).status).toBe(200)
    expect(cf.rules).toHaveLength(0)
    expect(served[appId]).toEqual([])
    expect(
      [...cf.records.values()].some((r) => r.name === hostname)
    ).toBeFalse()
    expect((await send("GET", cdn + "/cloudflare")).data.status).toBeNull()
    expect((await send("GET", cdn)).data).toMatchObject({
      mode: "off",
      cache_paths: [],
      headers: {},
    })
  })

  it("asks before a direct domain takes its CDN away", async () => {
    await connect()
    runConnector = true
    await db
      .update(apps)
      .set({ status: "running", domain: routeHost })
      .where(eq(apps.id, appId))
    await db.insert(totp_secrets).values({
      id: "totp-" + org,
      user_id: owner.id,
      secret_encrypted: "x",
      verified_at: new Date(),
    })
    const { hostname } = input()
    const url = "/apps/" + appId + "/domains/site-" + org
    const enable = async () =>
      expect(
        (await send("PUT", cdn + "/cloudflare", input())).data.ready
      ).toBeTrue()

    // Moving it to a tunnel.
    await enable()
    const move = (removeCdn?: boolean) =>
      send("POST", base + "/publications", { hostname, appId, removeCdn })
    expect((await move()).data.error.code).toBe("CF_CDN_ATTACHED")
    expect(cf.records.size).toBe(1)
    expect((await move(true)).status).toBe(200)
    expect(cf.rules).toHaveLength(0)
    expect([...cf.records.values()].map((r) => r.type)).toEqual(["CNAME"])

    // Deleting it.
    await send("DELETE", base + "/publications/" + hostname)
    const now = new Date()
    await db.insert(domains).values({
      id: "site-" + org,
      app_id: appId,
      hostname,
      verify_token: "proof",
      created_at: now,
      updated_at: now,
    })
    await enable()
    expect((await send("DELETE", url)).data.error.code).toBe("CF_CDN_ATTACHED")
    expect(cf.rules).toHaveLength(1)
    const gone = await router.request(url + "?remove_cdn=true", {
      method: "DELETE",
    })
    expect(gone.status).toBe(204)
    expect(cf.rules).toHaveLength(0)
    expect(cf.records.size).toBe(0)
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
    expect(
      (await send("POST", cdn + "/cloudflare/purge", { paths: ["no-slash"] }))
        .status
    ).toBe(400)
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
    expect((await send("DELETE", path, { confirm: "demo" })).status).toBe(202)
    const goneBy = Date.now() + 5_000
    while (cf.tunnels.size && Date.now() < goneBy) await Bun.sleep(50)
    expect(cf.tunnels.size).toBe(0)
  })

  it("lists only workspace tunnels, retries a failed connector, and leaves foreign tunnels alone", async () => {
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
    expect(result.data.serviceId).toBeNull()
    const installBy = Date.now() + 5_000
    while (installCalls < 1 && Date.now() < installBy) await Bun.sleep(50)
    expect(installCalls).toBe(1)
    const listing = await send(
      "GET",
      base + "/tunnels?accountId=" + cf.accountId
    )
    expect(listing.data.tunnels).toHaveLength(1)
    expect(listing.data.tunnels[0]).toMatchObject({
      name: "qa",
      managed: true,
      serviceId: null,
    })
    expect(
      listing.data.tunnels.some(
        (tunnel: { id: string }) => tunnel.id === foreign.id
      )
    ).toBeFalse()
    expect(listing.data.foreign).toEqual([
      { id: foreign.id, name: foreign.name, status: foreign.status },
    ])
    expect(
      (
        await send("DELETE", base + "/tunnels/" + foreign.id, {
          confirm: foreign.name,
        })
      ).status
    ).toBe(404)
    expect(cf.tunnels.has(foreign.id)).toBeTrue()

    const id = result.data.id as string
    runConnector = true
    expect(
      (
        await send("POST", base + "/tunnels/" + id + "/connector", {
          action: "install",
        })
      ).status
    ).toBe(200)
    expect(installCalls).toBe(2)
    const retried = await send(
      "GET",
      base + "/tunnels?accountId=" + cf.accountId
    )
    expect(retried.data.tunnels[0].serviceId).toBeString()

    cf.tunnels.get(id)!.status = "inactive"
    cf.tunnels.get(id)!.connections = []
    expect(
      (await send("DELETE", base + "/tunnels/" + id, { confirm: "qa" })).status
    ).toBe(202)
    const deadline = Date.now() + 5_000
    let afterDelete = await send(
      "GET",
      base + "/tunnels?accountId=" + cf.accountId
    )
    while (afterDelete.data.tunnels.length && Date.now() < deadline) {
      await Bun.sleep(50)
      afterDelete = await send(
        "GET",
        base + "/tunnels?accountId=" + cf.accountId
      )
    }
    expect(cf.tunnels.has(id)).toBeFalse()
    expect(cf.tunnels.has(foreign.id)).toBeTrue()
    expect(afterDelete.data.tunnels).toHaveLength(0)
    expect(afterDelete.data.foreign).toEqual([
      { id: foreign.id, name: foreign.name, status: foreign.status },
    ])

    const [connection] = await db
      .select()
      .from(cloudflare_connections)
      .where(eq(cloudflare_connections.org_id, org))
    const missing = "missing-" + org
    await db.insert(cloudflare_tunnels).values({
      id: missing,
      connection_id: connection!.id,
      account_id: cf.accountId,
      name: missing,
    })
    const stale = await send("GET", base + "/tunnels?accountId=" + cf.accountId)
    expect(stale.data.tunnels).toEqual([
      expect.objectContaining({
        id: missing,
        name: missing,
        status: "unknown",
        managed: true,
      }),
    ])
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
    const rotate = () => send("PUT", base + "/connection", { api_token: token })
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

  it("publishes the public hostname, switches apps and recovers a lost response", async () => {
    await connect()
    const id = (
      await send("POST", base + "/tunnels", {
        name: "demo",
        accountId: cf.accountId,
      })
    ).data.id as string
    const path = base + "/tunnels/" + id + "/routes"
    const hostname = org + ".example.test"
    const first = org + "-1.localhost"
    const second = org + "-2.localhost"
    const other = "other-" + org
    const now = new Date()
    await db
      .update(apps)
      .set({ status: "running", domain: first })
      .where(eq(apps.id, appId))
    await db.insert(apps).values({
      id: other,
      project_id: org,
      name: other,
      slug: other,
      status: "running",
      domain: second,
      created_at: now,
      updated_at: now,
    })
    const save = (
      app: string,
      previousOrigin?: string,
      requireAccess = false
    ) => {
      routeHost = app === appId ? first : second
      return send("PUT", path, {
        zoneId: cf.zone.id,
        hostname,
        appId: app,
        requireAccess,
        ...(previousOrigin && { previousOrigin }),
      })
    }
    const remove = () =>
      send("DELETE", path + "/" + hostname, { confirm: hostname })
    const rule = () => cf.configs.get(id)!.ingress[0]!
    const saved = async () =>
      (
        await db
          .select()
          .from(cloudflare_tunnel_routes)
          .where(eq(cloudflare_tunnel_routes.hostname, hostname))
      )[0]!

    expect((await save(appId)).status).toBe(200)
    // The app must see the address visitors use, not its internal name.
    expect(rule()).toMatchObject({
      hostname,
      service: "http://caddy:8088",
      originRequest: { httpHostHeader: hostname },
    })
    expect(served).toEqual({ [appId]: [hostname] })

    // Access was requested but is not set up: the new app must stay private.
    expect((await save(other, first, true)).status).toBe(409)
    expect(served).toEqual({ [appId]: [hostname] })

    // Cloudflare applied the change but its answer was lost.
    intercept = (url, method, forward) =>
      method === "PUT" && url.endsWith("/configurations")
        ? forward().then(() => Promise.reject(new Error("lost")))
        : null
    expect((await save(other, first)).status).toBe(502)
    intercept = () => null
    expect(await saved()).toMatchObject({ app_id: other, status: "failed" })
    expect(served).toEqual({ [appId]: [], [other]: [hostname] })
    expect((await save(other, first)).status).toBe(409)
    expect((await save(other, second)).status).toBe(200)
    expect((await saved()).status).toBe("configured")

    // A rule somebody else wrote for this hostname is never overwritten.
    rule().originRequest!.httpHostHeader = "foreign.localhost"
    expect((await save(other, second)).status).toBe(409)
    expect((await remove()).status).toBe(409)
    rule().originRequest!.httpHostHeader = hostname
    expect((await remove()).status).toBe(200)
    expect(cf.configs.get(id)!.ingress).toEqual([
      { service: "http_status:404" },
    ])
    expect(served[other]).toEqual([])
  })
  it("creates the DNS of a custom domain without touching existing records", async () => {
    const options = { fetchFn, publicHost: "203.0.114.7" }
    const domain = {
      id: "dom-" + org,
      hostname: "shop.example.test",
      verify_token: "proof",
    }
    const create = (over: object = {}, host = options.publicHost) =>
      createDomainRecords(
        db,
        org,
        { ...domain, ...over },
        { ...options, publicHost: host }
      )
    const names = () =>
      [...cf.records.values()].map((r) => `${r.type} ${r.name} ${r.content}`)
    expect(await create()).toBe("skipped")
    await connect()
    // Nobody could reach these from the Internet.
    for (const host of ["localhost", "192.168.1.20"])
      expect(await create({}, host)).toBe("skipped")
    expect(await create({ hostname: "shop.other.test" })).toBe("skipped")
    expect(cf.records.size).toBe(0)

    expect(await create()).toBe("created")
    expect(names().sort()).toEqual([
      "A shop.example.test 203.0.114.7",
      "TXT _ploydok-verify.shop.example.test proof",
    ])
    expect([...cf.records.values()].some((r) => r.proxied)).toBeFalse()
    expect(await create()).toBe("exists")
    expect(cf.records.size).toBe(2)

    // The managed CDN may switch the proxy on for our own record.
    await db.insert(domains).values({
      id: "shop-" + org,
      app_id: appId,
      hostname: domain.hostname,
      verify_token: "proof",
      created_at: new Date(),
      updated_at: new Date(),
    })
    const proxied = {
      ...input(),
      hostname: domain.hostname,
      origin: "203.0.114.7",
    }
    expect(
      (await send("PUT", cdn + "/cloudflare", proxied)).data.ready
    ).toBeTrue()
    expect(cf.records.size).toBe(2)

    cf.records.set("mine", {
      id: "mine",
      type: "A",
      name: "taken.example.test",
      content: "198.51.100.9",
      proxied: false,
      ttl: 1,
      modified_on: "",
    })
    expect(await create({ hostname: "taken.example.test" })).toBe("conflict")
    expect(cf.records.size).toBe(3)
    cf.behavior.rejectDns = true
    expect(await create({ hostname: "late.example.test" })).toBe("failed")
  })

  it("removes only its own Cloudflare objects when an app is deleted", async () => {
    await connect()
    const now = new Date()
    const hostname = org + ".example.test"
    const domain = {
      id: "dom-" + org,
      app_id: appId,
      hostname: "shop-" + hostname,
      verify_token: "proof",
      created_at: now,
      updated_at: now,
    }
    await db.insert(domains).values(domain)
    await createDomainRecords(db, org, domain, {
      fetchFn,
      publicHost: "203.0.114.7",
    })
    expect(
      (await send("PUT", cdn + "/cloudflare", input())).data.ready
    ).toBeTrue()
    const id = (
      await send("POST", base + "/tunnels", {
        name: "demo",
        accountId: cf.accountId,
      })
    ).data.id as string
    await db
      .update(apps)
      .set({ status: "running", domain: routeHost })
      .where(eq(apps.id, appId))
    expect(
      (
        await send("PUT", base + "/tunnels/" + id + "/routes", {
          zoneId: cf.zone.id,
          hostname,
          appId,
          requireAccess: false,
        })
      ).status
    ).toBe(200)
    const foreign = {
      id: "mine",
      type: "TXT",
      name: domain.hostname,
      content: "keep me",
      proxied: false,
      ttl: 1,
      modified_on: "",
    }
    cf.records.set("mine", foreign)
    expect(cf.records.size).toBe(5)

    // Cloudflare is down: say what is left instead of failing.
    intercept = () => Promise.reject(new Error("offline"))
    const leftovers = await removeAppFromCloudflare(db, appId, fetchFn)
    expect(leftovers).toHaveLength(4)
    expect(leftovers.join()).toContain(hostname)

    intercept = () => null
    expect(await removeAppFromCloudflare(db, appId, fetchFn)).toEqual([])
    expect([...cf.records.values()]).toEqual([foreign])
    expect(cf.rules).toEqual([])
    expect(cf.configs.get(id)!.ingress).toEqual([
      { service: "http_status:404" },
    ])
  })
  it("removes both tunnel routes when two apps are deleted at once", async () => {
    await connect()
    const now = new Date()
    const other = appId + "-2"
    await db.insert(apps).values({
      id: other,
      project_id: org,
      name: other,
      slug: other,
      created_at: now,
      updated_at: now,
    })
    const id = (
      await send("POST", base + "/tunnels", {
        name: "demo",
        accountId: cf.accountId,
      })
    ).data.id as string
    for (const target of [appId, other]) {
      routeHost = target + ".localhost"
      await db
        .update(apps)
        .set({ status: "running", domain: routeHost })
        .where(eq(apps.id, target))
      const { status } = await send(
        "PUT",
        base + "/tunnels/" + id + "/routes",
        {
          zoneId: cf.zone.id,
          hostname: target + ".example.test",
          appId: target,
          requireAccess: false,
        }
      )
      expect(status).toBe(200)
    }
    expect(cf.configs.get(id)!.ingress).toHaveLength(3)

    // Slow writes: both deletions would read the same configuration.
    intercept = (path, method, forward) =>
      method === "PUT" && path.endsWith("/configurations")
        ? new Promise((resolve) => setTimeout(() => resolve(forward()), 200))
        : null
    expect(
      await Promise.all(
        [appId, other].map((app) => removeAppFromCloudflare(db, app, fetchFn))
      )
    ).toEqual([[], []])
    expect(cf.configs.get(id)!.ingress).toEqual([
      { service: "http_status:404" },
    ])
  })

  it("publishes an app in one step and shares one tunnel", async () => {
    await connect()
    await db
      .update(apps)
      .set({ status: "running", domain: routeHost })
      .where(eq(apps.id, appId))
    const publish = (hostname: string, app = appId) =>
      send("POST", base + "/publications", { hostname, appId: app })
    const one = org + ".example.test"
    const two = "two-" + one

    expect((await publish("app.other.test")).data.error.code).toBe("CF_ZONE")
    cf.records.set("mine", {
      id: "mine",
      type: "A",
      name: "taken.example.test",
      content: "198.51.100.9",
      proxied: false,
      ttl: 1,
      modified_on: "",
    })
    expect((await publish("taken.example.test")).data.error.code).toBe(
      "CF_DNS_CONFLICT"
    )
    // Neither refusal may leave a tunnel behind.
    expect(cf.tunnels.size).toBe(0)

    expect((await publish(one)).data.error.code).toBe("CF_INSTALL")
    runConnector = true
    expect((await publish(one)).data).toEqual({ live: true })
    expect((await publish(two)).status).toBe(200)
    expect(cf.tunnels.size).toBe(1)
    expect(installCalls).toBe(2)
    expect([...cf.tunnels.values()][0]!.name).toBe("ploydok-" + org)
    expect(served[appId]!.sort()).toEqual([one, two].sort())
    expect(await listServicesForProject(db, org)).toEqual([])
    expect(
      await listDomainAccess(db, appId, [], async () => "unknown")
    ).toContainEqual({ hostname: one, access: "tunnel", tunnel: "configured" })

    expect((await publish(one, "someone-else")).status).toBe(409)
    expect((await send("DELETE", base + "/publications/" + one)).status).toBe(
      200
    )
    expect((await send("DELETE", base + "/publications/" + one)).status).toBe(
      404
    )
    expect(served[appId]).toEqual([two])
    expect([...cf.records.values()].map((r) => r.name).sort()).toEqual(
      ["taken.example.test", two].sort()
    )
  })

  it("moves a hostname between direct access and the tunnel", async () => {
    await connect()
    runConnector = true
    const publicHost = "203.0.114.7"
    const hostname = org + ".example.test"
    const now = new Date()
    const direct = {
      id: "dom-" + org,
      app_id: appId,
      hostname,
      verify_token: "proof",
      created_at: now,
      updated_at: now,
    }
    await db
      .update(apps)
      .set({ status: "running", domain: routeHost })
      .where(eq(apps.id, appId))
    await db.insert(domains).values(direct)
    expect(
      await createDomainRecords(db, org, direct, { fetchFn, publicHost })
    ).toBe("created")
    const types = () => [...cf.records.values()].map((r) => r.type).sort()

    expect(
      (await send("POST", base + "/publications", { hostname, appId })).status
    ).toBe(200)
    expect(types()).toEqual(["CNAME"])
    expect(dropped).toEqual([direct.id])
    expect(
      await db.select().from(domains).where(eq(domains.id, direct.id))
    ).toEqual([])

    const back = { ...direct, id: "back-" + org }
    await db.insert(domains).values(back)
    const publisher = tunnelPublisher(
      db,
      {
        publish: async (id: string) => void (served[id] = []),
      } as TunnelRuntime,
      fetchFn
    )
    // Without a public address the tunnel is the only way in: keep it.
    expect(await publisher.serveDirectly(org, appId, back, "localhost")).toBe(
      "skipped"
    )
    expect(types()).toEqual(["CNAME"])
    expect(await publisher.serveDirectly(org, appId, back, publicHost)).toBe(
      "created"
    )
    expect(types()).toEqual(["A", "TXT"])
    expect(served[appId]).toEqual([])
  })

  it("retries a local tunnel delete after Cloudflare removal even if the creator is gone", async () => {
    await connect()
    runConnector = true
    const created = await send("POST", base + "/tunnels", {
      name: "retry-del",
      accountId: cf.accountId,
      install: true,
    })
    expect(created.status).toBe(202)
    const id = created.data.id as string
    const installedBy = Date.now() + 5_000
    let listing = await send("GET", base + "/tunnels?accountId=" + cf.accountId)
    while (!listing.data.tunnels[0]?.serviceId && Date.now() < installedBy) {
      await Bun.sleep(50)
      listing = await send("GET", base + "/tunnels?accountId=" + cf.accountId)
    }
    expect(listing.data.tunnels[0].serviceId).toBeString()
    cf.tunnels.get(id)!.status = "inactive"
    cf.tunnels.get(id)!.connections = []
    failConnectorDelete = true
    expect(
      (await send("DELETE", base + "/tunnels/" + id, { confirm: "retry-del" }))
        .status
    ).toBe(202)
    const remoteGoneBy = Date.now() + 5_000
    while (cf.tunnels.has(id) && Date.now() < remoteGoneBy) await Bun.sleep(50)
    expect(cf.tunnels.has(id)).toBeFalse()
    listing = await send("GET", base + "/tunnels?accountId=" + cf.accountId)
    expect(listing.data.tunnels[0]).toMatchObject({ id, deleting: true })
    await db
      .update(cloudflare_connections)
      .set({ created_by_user_id: null })
      .where(eq(cloudflare_connections.org_id, org))
    const reused = await send("POST", base + "/tunnels", {
      name: "retry-del",
      accountId: cf.accountId,
    })
    expect(reused.status).toBe(201)
    failConnectorDelete = false
    const cleanedBy = Date.now() + 5_000
    listing = await send("GET", base + "/tunnels?accountId=" + cf.accountId)
    while (
      listing.data.tunnels.some((tunnel: { id: string }) => tunnel.id === id) &&
      Date.now() < cleanedBy
    ) {
      await Bun.sleep(50)
      listing = await send("GET", base + "/tunnels?accountId=" + cf.accountId)
    }
    expect(
      listing.data.tunnels.some((tunnel: { id: string }) => tunnel.id === id)
    ).toBeFalse()
    expect(
      listing.data.tunnels.some(
        (tunnel: { name: string }) => tunnel.name === "retry-del"
      )
    ).toBeTrue()
  })

  it("refuses publication and route deletion while a tunnel is deleting", async () => {
    await connect()
    await db
      .update(apps)
      .set({ status: "running", domain: "app.localhost" })
      .where(eq(apps.id, appId))
    const id = (
      await send("POST", base + "/tunnels", {
        name: "hold",
        accountId: cf.accountId,
      })
    ).data.id as string
    const hostname = "hold.example.test"
    expect(
      (
        await send("PUT", base + "/tunnels/" + id + "/routes", {
          zoneId: cf.zone.id,
          hostname,
          appId,
        })
      ).status
    ).toBe(200)
    await db
      .update(cloudflare_tunnels)
      .set({ deleting_at: new Date() })
      .where(eq(cloudflare_tunnels.id, id))
    expect(
      (
        await send("PUT", base + "/tunnels/" + id + "/routes", {
          zoneId: cf.zone.id,
          hostname: "other.example.test",
          appId,
        })
      ).status
    ).toBe(409)
    expect(
      (
        await send("DELETE", base + "/tunnels/" + id + "/routes/" + hostname, {
          confirm: hostname,
        })
      ).status
    ).toBe(409)
    const published = await send("POST", base + "/publications", {
      hostname: org + ".example.test",
      appId,
    })
    if (published.status === 200) {
      const routes = await db
        .select()
        .from(cloudflare_tunnel_routes)
        .where(eq(cloudflare_tunnel_routes.hostname, org + ".example.test"))
      expect(routes[0]?.tunnel_id).not.toBe(id)
    }
    const publisher = tunnelPublisher(
      db,
      {
        publish: async () => undefined,
        tunnelHosts: async () => [],
      } as unknown as TunnelRuntime,
      fetchFn
    )
    await expect(publisher.unpublish(org, hostname)).rejects.toMatchObject({
      status: 409,
    })
  })

  it("refuses delete while connector install is in flight so the service cannot orphan", async () => {
    await connect()
    runConnector = true
    let release: () => void = () => undefined
    installHold = new Promise<void>((resolve) => {
      release = resolve
    })
    const created = await send("POST", base + "/tunnels", {
      name: "held",
      accountId: cf.accountId,
      install: true,
    })
    expect(created.status).toBe(202)
    const id = created.data.id as string
    const startedBy = Date.now() + 5_000
    while (installCalls < 1 && Date.now() < startedBy) await Bun.sleep(20)
    expect(installCalls).toBe(1)
    expect(
      (await send("DELETE", base + "/tunnels/" + id, { confirm: "held" }))
        .status
    ).toBe(409)
    release()
    installHold = null
    const installedBy = Date.now() + 5_000
    let listing = await send("GET", base + "/tunnels?accountId=" + cf.accountId)
    while (!listing.data.tunnels[0]?.serviceId && Date.now() < installedBy) {
      await Bun.sleep(50)
      listing = await send("GET", base + "/tunnels?accountId=" + cf.accountId)
    }
    const serviceId = listing.data.tunnels[0].serviceId as string
    expect(serviceId).toBeString()
    expect(
      (await db.select().from(services).where(eq(services.id, serviceId)))
        .length
    ).toBe(1)
    cf.tunnels.get(id)!.status = "inactive"
    cf.tunnels.get(id)!.connections = []
    expect(
      (await send("DELETE", base + "/tunnels/" + id, { confirm: "held" }))
        .status
    ).toBe(202)
    const goneBy = Date.now() + 5_000
    listing = await send("GET", base + "/tunnels?accountId=" + cf.accountId)
    while (listing.data.tunnels.length && Date.now() < goneBy) {
      await Bun.sleep(50)
      listing = await send("GET", base + "/tunnels?accountId=" + cf.accountId)
    }
    expect(listing.data.tunnels).toHaveLength(0)
    expect(
      (await db.select().from(services).where(eq(services.id, serviceId)))
        .length
    ).toBe(0)
  })

  it("lists a failed asynchronous connector install on the tunnel", async () => {
    await connect()
    const created = await send("POST", base + "/tunnels", {
      name: "broken",
      accountId: cf.accountId,
      install: true,
    })
    expect(created.status).toBe(202)
    const failedBy = Date.now() + 5_000
    let listing = await send("GET", base + "/tunnels?accountId=" + cf.accountId)
    while (!listing.data.tunnels[0]?.installError && Date.now() < failedBy) {
      await Bun.sleep(50)
      listing = await send("GET", base + "/tunnels?accountId=" + cf.accountId)
    }
    expect(listing.data.tunnels[0]).toMatchObject({
      name: "broken",
      serviceId: null,
      serviceStatus: "failed",
      installError: "CF_UNAVAILABLE",
    })
  })
})
