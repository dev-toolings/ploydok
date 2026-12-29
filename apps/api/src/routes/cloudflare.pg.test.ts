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
  type Db,
} from "@ploydok/db"
import { createCloudflareRouter, type CloudflareEnv } from "./cloudflare"
import { createCdnRouter } from "./apps-cdn"
import { purgeCloudflareForApp } from "../cloudflare/purge"
import { getCaddyTlsOptionsForDomain } from "../domains/caddy-tls"
import { makeTestDb, TEST_PG_URL } from "../test/db-helpers"
import { cloudflareFixture } from "../test/cloudflare"
import type { AuthUser } from "../auth/middleware"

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
    router = new Hono<CloudflareEnv>()
    router.use("*", async (c, next) => {
      c.set("user", user)
      await next()
    })
    router.route(
      "/orgs",
      createCloudflareRouter(db, {
        fetchFn: cf.fetchFn,
        runtime: {
          routeHost: async () => "app.localhost",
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
    router.route("/apps", createCdnRouter(db, { cloudflareFetch: cf.fetchFn }))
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
})
