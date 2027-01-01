// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { CaddyClient } from "../../src/caddy/client.js"
import type { CaddyConfig, CaddyServer } from "../../src/caddy/types.js"
import { env } from "../../src/env"

// ---------------------------------------------------------------------------
// Minimal HTTP server harness using Bun.serve
// ---------------------------------------------------------------------------

interface MockRequest {
  method: string
  path: string
  body: unknown
}

interface MockResponse {
  status: number
  body: unknown
}

type Handler = (req: MockRequest) => MockResponse

let server: ReturnType<typeof Bun.serve> | null = null
let handler: Handler = () => ({ status: 200, body: null })

function startServer(): string {
  server = Bun.serve({
    port: 0, // random free port
    fetch(req) {
      const url = new URL(req.url)
      return req.text().then((text) => {
        let body: unknown = null
        try {
          body = text ? JSON.parse(text) : null
        } catch {
          body = text
        }
        const result = req.method === "POST" && (url.pathname === "/config/logging" || url.pathname.endsWith("/logs"))
          ? { status: 200, body: null }
          : handler({ method: req.method, path: url.pathname, body })
        return new Response(
          result.body !== null ? JSON.stringify(result.body) : "",
          {
            status: result.status,
            headers: { "Content-Type": "application/json" },
          }
        )
      })
    },
  })
  return `http://127.0.0.1:${server.port}`
}

function stopServer(): void {
  server?.stop(true)
  server = null
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("CaddyClient", () => {
  let baseUrl: string
  let client: CaddyClient

  beforeEach(() => {
    baseUrl = startServer()
    client = new CaddyClient(baseUrl)
  })

  afterEach(() => {
    stopServer()
  })

  // -------------------------------------------------------------------------
  // getConfig
  // -------------------------------------------------------------------------

  test("getConfig returns parsed config", async () => {
    const mockConfig: CaddyConfig = { apps: { http: { servers: {} } } }
    handler = () => ({ status: 200, body: mockConfig })

    const config = await client.getConfig()
    expect(config).toEqual(mockConfig)
  })

  test("getConfig returns empty object when Caddy returns null", async () => {
    handler = () => ({ status: 200, body: null })

    const config = await client.getConfig()
    expect(config).toEqual({})
  })

  test("getConfig throws on non-2xx", async () => {
    handler = () => ({ status: 500, body: { error: "oops" } })

    await expect(client.getConfig()).rejects.toThrow(
      "CaddyClient.getConfig failed: 500"
    )
  })

  test("getLiveRoutes returns only the app's routes and hides password hashes", async () => {
    const route = (id: string) => ({
      "@id": id,
      handle: [
        {
          handler: "authentication",
          providers: {
            http_basic: { accounts: [{ username: "u", password: "$2b$hash" }] },
          },
        },
      ],
    })
    handler = () => ({
      status: 200,
      body: {
        srv0: {
          listen: [":443"],
          routes: [route("ploydok-a"), route("ploydok-other"), {}],
        },
        tunnels: { listen: [":8088"], routes: [route("ploydok-a-tunnels")] },
      },
    })

    const live = await client.getLiveRoutes(["a"])
    expect(live.map((r) => [r.server, r.listen, r.route["@id"]])).toEqual([
      ["srv0", [":443"], "ploydok-a"],
      ["tunnels", [":8088"], "ploydok-a-tunnels"],
    ])
    expect(JSON.stringify(live)).not.toContain("$2b$hash")
  })

  test("purgeCache empties the hostnames of cached routes only", async () => {
    const calls: Array<{ method: string; path: string; body: unknown }> = []
    const route = (id: string, host: string, cached: boolean) => ({
      "@id": id,
      match: [{ host: [host] }],
      handle: cached
        ? [{ handler: "subroute", routes: [{ handle: [{ handler: "cache" }] }] }]
        : [],
    })
    const routes = [
      route("ploydok-a", "a.test", true),
      route("ploydok-domain-d", "*.d.test", true),
      route("ploydok-b", "b.test", false),
    ]
    handler = (req) => {
      calls.push(req)
      return req.method === "GET"
        ? { status: 200, body: { srv0: { routes } } }
        : { status: 200, body: null }
    }

    await client.purgeCache(["b"])
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(0)

    await client.purgeCache(["a", "domain-d", "b"])
    const post = calls.find((c) => c.method === "POST")
    expect(post?.path).toBe("/souin-api/souin")
    expect(post?.body).toEqual({
      type: "origin",
      selectors: ["a.test", ".d.test"],
      purge: true,
    })
  })

  test("uses CADDY_ADMIN_URL as the default base URL", async () => {
    const previous = process.env["CADDY_ADMIN_URL"]
    process.env["CADDY_ADMIN_URL"] = baseUrl
    handler = () => ({ status: 200, body: { apps: { http: { servers: {} } } } })

    try {
      const defaultClient = new CaddyClient()
      const config = await defaultClient.getConfig()
      expect(config).toEqual({ apps: { http: { servers: {} } } })
    } finally {
      if (previous === undefined) {
        delete process.env["CADDY_ADMIN_URL"]
      } else {
        process.env["CADDY_ADMIN_URL"] = previous
      }
    }
  })

  // -------------------------------------------------------------------------
  // upsertRoute — app routes are prepended before the control-plane fallback
  // -------------------------------------------------------------------------

  test("moves private generated names to HTTP atomically and keeps custom domains on HTTPS", async () => {
    const saved = { ...env }
    const base = "192-168-20-42.sslip.io"
    const id = "ploydok-catalogue"
    const ctl = { match: [{ host: ["192.168.20.42"] }] }
    const fallback = { terminal: true }
    let servers: Record<string, CaddyServer> = {
      srv0: { listen: [":443"], routes: [{ "@id": id }, ctl] },
      plain: { listen: [":80"], routes: [fallback] },
    }
    let changes = 0
    handler = (req) => {
      if (req.path === "/config/") return { status: 200, body: { apps: { http: { servers } } } }
      if (req.path !== "/config/apps/http/servers") return { status: 404, body: null }
      if (req.method === "PATCH") {
        changes++
        servers = req.body as typeof servers
      }
      return { status: 200, body: servers }
    }
    const setHost = (host: string) => client.upsertRoute({
      appId: "catalogue", host, upstream: "shop:8080", accessLogs: false,
    })
    try {
      Object.assign(env, {
        PLOYDOK_PUBLIC_HOST: "192.168.20.42",
        PLOYDOK_DOMAIN_BASE: base,
        PLOYDOK_PUBLIC_SCHEME: "https",
        PLOYDOK_PUBLIC_PORT: undefined,
      })
      await setHost(`shop.${base}`)
      expect(servers.srv0?.routes).toEqual([ctl])
      expect(servers.plain?.routes?.map(r => r["@id"])).toEqual([id, undefined])
      await setHost(`shop.${base}`)
      expect(changes).toBe(1)
      await setHost("shop.example.org")
      expect(servers.plain?.routes).toEqual([fallback])
      expect(servers.srv0?.routes?.map(r => r["@id"])).toEqual([id, undefined])
      expect(changes).toBe(2)
    } finally {
      Object.assign(env, saved)
    }
  })

  test("upsertRoute prepends a new route before existing routes", async () => {
    const calls: MockRequest[] = []
    const existingConfig: CaddyConfig = {
      apps: { http: { servers: { srv0: { listen: [":80"], routes: [] } } } },
    }

    handler = (req) => {
      calls.push(req)
      if (req.method === "GET" && req.path === "/config/")
        return { status: 200, body: existingConfig }
      if (
        req.method === "GET" &&
        req.path === "/config/apps/http/servers/srv0/routes"
      )
        return {
          status: 200,
          body: [{ "@id": "control-plane", terminal: true }],
        }
      if (
        req.method === "PATCH" &&
        req.path === "/config/apps/http/servers/srv0/routes"
      )
        return { status: 200, body: null }
      return { status: 405, body: null }
    }

    await client.upsertRoute({
      host: "app1.localhost",
      upstream: "localhost:3001",
      appId: "app1",
    })

    const put = calls.find((c) => c.method === "PATCH")
    expect(put?.path).toBe("/config/apps/http/servers/srv0/routes")

    const routes = put?.body as Array<Record<string, unknown>>
    expect(routes[0]?.["@id"]).toBe("ploydok-app1")
    expect(routes[0]?.["terminal"]).toBe(true)
    expect(routes[1]?.["@id"]).toBe("control-plane")
  })

  test("upsertRoute replaces an existing route and keeps it first", async () => {
    const calls: MockRequest[] = []
    const existingConfig: CaddyConfig = {
      apps: { http: { servers: { srv0: { listen: [":80"], routes: [] } } } },
    }

    handler = (req) => {
      calls.push(req)
      if (req.method === "GET" && req.path === "/config/")
        return { status: 200, body: existingConfig }
      if (
        req.method === "GET" &&
        req.path === "/config/apps/http/servers/srv0/routes"
      )
        return {
          status: 200,
          body: [
            { "@id": "control-plane", terminal: true },
            { "@id": "ploydok-app2", terminal: true },
          ],
        }
      if (
        req.method === "PATCH" &&
        req.path === "/config/apps/http/servers/srv0/routes"
      )
        return { status: 200, body: null }
      return { status: 405, body: null }
    }

    await client.upsertRoute({
      host: "app2.localhost",
      upstream: "localhost:3002",
      appId: "app2",
    })

    const put = calls.find((c) => c.method === "PATCH")
    const routes = put?.body as Array<Record<string, unknown>>
    expect(routes.map((route) => route["@id"])).toEqual([
      "ploydok-app2",
      "control-plane",
    ])
  })

  test("upsertRoute repairs shadowed and duplicate routes without moving unrelated hosts", async () => {
    const app = {
      appId: "api",
      host: "api.example.com",
      upstream: "api:8080",
      accessLogs: false,
    }
    const target = {
      "@id": "ploydok-api",
      match: [{ host: [app.host] }],
      handle: client.buildHandlers(app.upstream),
      terminal: true,
    }
    const wildcard = { "@id": "ploydok-other", match: [{ host: ["*.example.com"] }] }
    const fallback = { terminal: true }
    const path = "/config/apps/http/servers/srv0/routes"
    let routes: unknown[] = []
    let writes = 0
    handler = (req) => {
      if (req.path === "/config/")
        return { status: 200, body: { apps: { http: { servers: { srv0: { routes } } } } } }
      if (req.path !== path) return { status: 405, body: null }
      if (req.method === "GET") return { status: 200, body: routes }
      if (req.method !== "PATCH") return { status: 405, body: null }
      writes++
      routes = req.body as unknown[]
      return { status: 200, body: null }
    }
    for (const prefix of [fallback, wildcard, target]) {
      routes = [prefix, target]
      writes = 0
      await client.upsertRoute(app)
      expect(routes).toEqual(prefix === target ? [target] : [target, prefix])
      await client.upsertRoute(app)
      expect(writes).toBe(1)
    }
  })

  test("upsertStaticRoute writes a file_server route with SPA fallback", async () => {
    const calls: MockRequest[] = []
    const existingConfig: CaddyConfig = {
      apps: { http: { servers: { srv0: { listen: [":80"], routes: [] } } } },
    }

    handler = (req) => {
      calls.push(req)
      if (req.method === "GET" && req.path === "/config/")
        return { status: 200, body: existingConfig }
      if (
        req.method === "GET" &&
        req.path === "/config/apps/http/servers/srv0/routes"
      )
        return { status: 200, body: [] }
      if (
        req.method === "PATCH" &&
        req.path === "/config/apps/http/servers/srv0/routes"
      )
        return { status: 200, body: null }
      return { status: 405, body: null }
    }

    await client.upsertStaticRoute({
      host: "static.localhost",
      root: "/var/lib/ploydok/static/app1/current",
      appId: "app1",
      spaFallback: true,
    })

    const put = calls.find((c) => c.method === "PATCH")
    const routes = put?.body as Array<{
      handle?: Array<{ handler?: string; routes?: unknown[] }>
    }>
    const posted = routes[0]!
    expect(posted.handle?.[2]?.handler).toBe("subroute")
    expect(posted.handle?.[2]?.routes).toHaveLength(2)
  })

  test("upsertStaticRoute can disable SPA fallback and expose a direct file_server", async () => {
    const calls: MockRequest[] = []
    const existingConfig: CaddyConfig = {
      apps: { http: { servers: { srv0: { listen: [":80"], routes: [] } } } },
    }

    handler = (req) => {
      calls.push(req)
      if (req.method === "GET" && req.path === "/config/")
        return { status: 200, body: existingConfig }
      if (
        req.method === "GET" &&
        req.path === "/config/apps/http/servers/srv0/routes"
      )
        return { status: 200, body: [] }
      if (
        req.method === "PATCH" &&
        req.path === "/config/apps/http/servers/srv0/routes"
      )
        return { status: 200, body: null }
      return { status: 405, body: null }
    }

    await client.upsertStaticRoute({
      host: "static.localhost",
      root: "/var/lib/ploydok/static/app1/current",
      appId: "app1",
      spaFallback: false,
    })

    const put = calls.find((c) => c.method === "PATCH")
    const routes = put?.body as Array<{
      handle?: Array<{ handler?: string; root?: string }>
    }>
    const posted = routes[0]!
    expect(posted.handle?.slice(2)).toEqual([
      {
        handler: "file_server",
        root: "/var/lib/ploydok/static/app1/current",
      },
    ])
  })

  test("upsertStaticRoute injects CDN handlers ahead of the static file_server", async () => {
    const calls: MockRequest[] = []
    const existingConfig: CaddyConfig = {
      apps: { http: { servers: { srv0: { listen: [":80"], routes: [] } } } },
    }

    handler = (req) => {
      calls.push(req)
      if (req.method === "GET" && req.path === "/config/")
        return { status: 200, body: existingConfig }
      if (
        req.method === "GET" &&
        req.path === "/config/apps/http/servers/srv0/routes"
      )
        return { status: 200, body: [] }
      if (
        req.method === "PATCH" &&
        req.path === "/config/apps/http/servers/srv0/routes"
      )
        return { status: 200, body: null }
      if (req.method === "PUT" && req.path === "/config/apps/cache")
        return { status: 200, body: null }
      return { status: 405, body: null }
    }

    await client.upsertStaticRoute({
      host: "static.localhost",
      root: "/var/lib/ploydok/static/app1/current",
      appId: "app1",
      spaFallback: false,
      middlewares: { cdn: {
        cdn_mode: "internal",
        cdn_cache_ttl_s: 900,
        cdn_cache_paths: ["/assets/*"],
        cdn_compression: true,
        cdn_image_optim: true,
        cdn_headers: '{"Cache-Control":"public, max-age=900"}',
        cdn_external_provider: null,
      } },
    })

    expect(calls.find((c) => c.method === "PUT")?.body).toEqual({
      api: { souin: { enable: true } },
    })
    const put = calls.find((c) => c.method === "PATCH")
    const routes = put?.body as Array<{
      handle?: Array<{
        handler?: string
        routes?: Array<{
          handle?: Array<{ handler?: string }>
        }>
        response?: { set?: Record<string, string[]> }
      }>
    }>
    const posted = routes[0]!
    const handlers = posted.handle?.slice(2) ?? []

    expect(handlers.map((handler) => handler.handler)).toEqual([
      "subroute",
      "encode",
      "subroute",
      "headers",
      "file_server",
    ])
    expect(handlers[0]?.routes?.[0]?.handle?.[0]?.handler).toBe("image_filter")
    expect(handlers[1]).toMatchObject({
      handler: "encode",
      encodings: { br: {}, zstd: {}, gzip: {} },
    })
    expect(handlers[2]?.routes?.[0]?.handle?.[0]).toMatchObject({
      handler: "cache",
      Configuration: { DefaultCache: { ttl: "900s" } },
    })
    expect(handlers[3]?.response?.set).toEqual({
      "Cache-Control": ["public, max-age=900"],
    })
    expect(handlers[4]).toMatchObject({
      handler: "file_server",
      root: "/var/lib/ploydok/static/app1/current",
    })
  })

  test("upsertRoute throws when route list update fails", async () => {
    const existingConfig: CaddyConfig = {
      apps: { http: { servers: { srv0: { listen: [":80"], routes: [] } } } },
    }
    handler = (req) => {
      if (req.method === "GET" && req.path === "/config/")
        return { status: 200, body: existingConfig }
      if (
        req.method === "GET" &&
        req.path === "/config/apps/http/servers/srv0/routes"
      )
        return { status: 200, body: [] }
      return { status: 500, body: { error: "internal" } }
    }

    await expect(
      client.upsertRoute({
        host: "app3.localhost",
        upstream: "localhost:3003",
        appId: "app3",
      })
    ).rejects.toThrow("CaddyClient.upsertRoute PATCH routes failed: 500")
  })

  test("getRouteHost reads only the requested app route", async () => {
    const calls: MockRequest[] = []
    handler = (req) => {
      calls.push(req)
      if (req.method === "GET" && req.path === "/id/ploydok-app-1") {
        return {
          status: 200,
          body: {
            "@id": "ploydok-app-1",
            match: [{ host: ["app.example.com"] }],
            handle: [],
          },
        }
      }
      return { status: 404, body: null }
    }

    await expect(client.getRouteHost("app-1")).resolves.toBe("app.example.com")
    expect(calls).toEqual([
      expect.objectContaining({
        method: "GET",
        path: "/id/ploydok-app-1",
      }),
    ])
  })

  test("getRouteHost returns null when the app route is absent", async () => {
    const calls: MockRequest[] = []
    handler = (req) => {
      calls.push(req)
      return { status: 404, body: { error: "not found" } }
    }

    await expect(client.getRouteHost("missing-app")).resolves.toBeNull()
    expect(calls).toEqual([
      expect.objectContaining({
        method: "GET",
        path: "/id/ploydok-missing-app",
      }),
    ])
  })

  // -------------------------------------------------------------------------
  // removeRoute
  // -------------------------------------------------------------------------

  test("removeRoute sends DELETE to /id/ploydok-{appId}", async () => {
    const calls: MockRequest[] = []
    handler = (req) => {
      calls.push(req)
      return { status: 200, body: null }
    }

    await client.removeRoute("myapp")

    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "DELETE /id/ploydok-myapp",
      "GET /id/ploydok-myapp-tunnels",
    ])
  })

  test("a tunnel follows its app route on an internal listener", async () => {
    // Just enough of Caddy: named servers, and routes addressed by @id.
    const servers: Record<string, CaddyServer> = {
      srv0: { listen: [":443"], routes: [] },
    }
    const base = "/config/apps/http/servers/"
    handler = ({ method, path, body }) => {
      const id = path.match(/^\/id\/(.+)$/)?.[1]
      if (id) {
        for (const server of Object.values(servers)) {
          const at = server.routes!.findIndex((r) => r["@id"] === id)
          if (at < 0) continue
          const found = server.routes![at]
          if (method === "DELETE") server.routes!.splice(at, 1)
          if (method === "PATCH") server.routes![at] = body as never
          return { status: 200, body: method === "GET" ? found : null }
        }
        return { status: 404, body: null }
      }
      const [name = "", part] = path.startsWith(base)
        ? path.slice(base.length).split("/")
        : []
      if (method === "GET")
        return {
          status: 200,
          body: part ? servers[name]!.routes : { apps: { http: { servers } } },
        }
      if (method === "PUT") servers[name] = structuredClone(body) as CaddyServer
      if (method === "PATCH") servers[name]!.routes = body as never
      if (method === "POST") servers[name]!.routes!.push(body as never)
      return { status: 200, body: null }
    }
    const tunnel = () => servers["ploydok_tunnels"]!
    const mirrored = () => tunnel().routes![0]!
    const main = () => servers["srv0"]!.routes![0]!

    await client.setUpstream("a", "a.localhost", { host: "blue", port: 80 }, {})
    await client.setTunnelHosts("a", ["www.example.test"])
    expect(tunnel().listen).toEqual([":8088"])
    // A certificate request would fail forever behind Cloudflare.
    expect(tunnel().automatic_https).toEqual({ disable: true })
    expect(mirrored().match).toEqual([{ host: ["www.example.test"] }])
    expect(mirrored().handle).toEqual(main().handle!)
    expect(await client.getTunnelHosts("a")).toEqual(["www.example.test"])

    await client.upsertRoute({
      appId: "a",
      host: "a.localhost",
      upstream: "green:80",
      middlewares: { basicAuth: { user: "u", pass_hash: "h" } },
    })
    expect(JSON.stringify(mirrored().handle)).toContain("green:80")
    expect(mirrored().handle).toEqual(main().handle!)

    await client.removeRoute("a")
    expect(mirrored().handle).toEqual([
      { handler: "static_response", status_code: 503 },
    ])
    await client.pruneTunnelRoutes([])
    expect(tunnel().routes).toEqual([])
  })

  test("removeRoute is idempotent: 404 is treated as success", async () => {
    handler = () => ({ status: 404, body: { error: "not found" } })

    // Should not throw
    await expect(client.removeRoute("ghost")).resolves.toBeUndefined()
  })

  test("removeRoute throws on unexpected error", async () => {
    handler = () => ({ status: 500, body: { error: "boom" } })

    await expect(client.removeRoute("bad")).rejects.toThrow(
      "CaddyClient.removeRoute failed: 500"
    )
  })

  // -------------------------------------------------------------------------
  // ensureBootstrap
  // -------------------------------------------------------------------------

  test("ensureBootstrap PUT /config/apps when config is empty", async () => {
    const calls: MockRequest[] = []

    handler = (req) => {
      calls.push(req)
      if (req.method === "GET") return { status: 200, body: null }
      if (req.method === "PUT") return { status: 200, body: null }
      return { status: 405, body: null }
    }

    await client.ensureBootstrap()

    expect(calls).toHaveLength(2)
    expect(calls[0]?.method).toBe("GET")
    expect(calls[1]?.method).toBe("PUT")
    expect(calls[1]?.path).toBe("/config/apps")

    const posted = calls[1]?.body as Record<string, unknown>
    const http = posted["http"] as Record<string, unknown>
    const servers = http["servers"] as Record<string, unknown>
    expect(servers["srv0"]).toBeDefined()
  })

  test("ensureBootstrap PUT /config/apps/http/servers/srv0 when only srv0 missing", async () => {
    const calls: MockRequest[] = []
    const existingConfig: CaddyConfig = {
      apps: { http: { servers: { srv1: { listen: [":443"], routes: [] } } } },
    }

    handler = (req) => {
      calls.push(req)
      if (req.method === "GET") return { status: 200, body: existingConfig }
      if (req.method === "PUT") return { status: 200, body: null }
      return { status: 405, body: null }
    }

    await client.ensureBootstrap()

    const put = calls.find((c) => c.method === "PUT")
    expect(put?.path).toBe("/config/apps/http/servers/srv0")
    const body = put?.body as Record<string, unknown>
    expect(body["listen"]).toEqual([":80"])
  })

  test("ensureBootstrap is a no-op when srv0 already exists", async () => {
    const calls: MockRequest[] = []

    const existingConfig: CaddyConfig = {
      apps: { http: { servers: { srv0: { listen: [":443"], routes: [] } } } },
    }

    handler = (req) => {
      calls.push(req)
      return { status: 200, body: existingConfig }
    }

    await client.ensureBootstrap()

    // Only the GET, no POST
    expect(calls).toHaveLength(1)
    expect(calls[0]?.method).toBe("GET")
  })

  test("ensureBootstrap throws when PUT fails", async () => {
    let callCount = 0

    handler = (req) => {
      callCount++
      if (req.method === "GET") return { status: 200, body: null }
      return { status: 503, body: { error: "unavailable" } }
    }

    await expect(client.ensureBootstrap()).rejects.toThrow(
      "CaddyClient.ensureBootstrap failed creating apps: 503"
    )
    expect(callCount).toBe(2)
  })

  // -------------------------------------------------------------------------
  // DNS-01 TLS policy
  // -------------------------------------------------------------------------

  test("buildDns01TlsPolicy renders correct Caddy JSON shape", () => {
    const policy = client.buildDns01TlsPolicy("app.example.com", "cloudflare", {
      api_token: "tok123",
      zone_id: "zone-abc",
    })

    expect(policy).toEqual({
      subjects: ["app.example.com"],
      issuers: [
        {
          module: "acme",
          challenges: {
            dns: {
              provider: {
                name: "cloudflare",
                api_token: "tok123",
              },
            },
          },
        },
      ],
    })
  })

  // -------------------------------------------------------------------------
  // buildHandlers — middleware combination snapshots
  // -------------------------------------------------------------------------

  test("buildHandlers with no middlewares returns only reverse_proxy", () => {
    const handlers = client.buildHandlers("localhost:3001")
    expect(handlers).toHaveLength(1)
    expect(handlers[0]).toMatchObject({
      handler: "reverse_proxy",
      upstreams: [{ dial: "localhost:3001" }],
    })
  })

  test("buildHandlers with basicAuth prepends authentication handler", () => {
    const handlers = client.buildHandlers("localhost:3001", {
      basicAuth: { user: "admin", pass_hash: "$2b$10$abc" },
    })
    expect(handlers).toHaveLength(2)
    expect(handlers[0]).toMatchObject({ handler: "authentication" })
    expect(handlers[1]).toMatchObject({ handler: "reverse_proxy" })
  })

  test("buildHandlers with rateLimit prepends rate_limit handler first", () => {
    const handlers = client.buildHandlers("localhost:3001", {
      rateLimit: { rps: 50 },
    })
    expect(handlers).toHaveLength(2)
    expect(handlers[0]).toMatchObject({
      handler: "rate_limit",
      rate_limits: { default: { max_events: 50, window: "1s" } },
    })
    expect(handlers[1]).toMatchObject({ handler: "reverse_proxy" })
  })

  test("buildHandlers with ipAllowlist prepends subroute handler", () => {
    const handlers = client.buildHandlers("localhost:3001", {
      ipAllowlist: ["10.0.0.0/8"],
    })
    expect(handlers).toHaveLength(2)
    // The 403 must carry the matcher itself: Caddy runs every matching route
    // of a subroute, so an unconditional 403 also blocks the listed addresses.
    expect(handlers[0]).toEqual({
      handler: "subroute",
      routes: [
        {
          match: [{ not: [{ client_ip: { ranges: ["10.0.0.0/8"] } }] }],
          handle: [{ handler: "static_response", status_code: 403 }],
          terminal: true,
        },
      ],
    })
    expect(handlers[1]).toMatchObject({ handler: "reverse_proxy" })
  })

  test("buildHandlers combined: order is rate_limit → subroute → auth → proxy", () => {
    const handlers = client.buildHandlers("localhost:3001", {
      rateLimit: { rps: 10 },
      ipAllowlist: ["192.168.0.0/24"],
      basicAuth: { user: "u", pass_hash: "h" },
    })
    expect(handlers).toHaveLength(4)
    expect(handlers[0]).toMatchObject({ handler: "rate_limit" })
    expect(handlers[1]).toMatchObject({ handler: "subroute" })
    expect(handlers[2]).toMatchObject({ handler: "authentication" })
    expect(handlers[3]).toMatchObject({ handler: "reverse_proxy" })
  })

  test("buildHandlers with rateLimit=0 skips rate_limit handler", () => {
    const handlers = client.buildHandlers("localhost:3001", {
      rateLimit: { rps: 0 },
    })
    expect(handlers).toHaveLength(1)
    expect(handlers[0]).toMatchObject({ handler: "reverse_proxy" })
  })

  test("buildHandlers with extraHandlers inserts before reverse_proxy", () => {
    const extraHandlers = [
      { handler: "headers", response: { headers: { "X-Custom": ["test"] } } },
    ]
    const handlers = client.buildHandlers("localhost:3001", {
      extraHandlers,
    })
    expect(handlers).toHaveLength(2)
    expect(handlers[0]).toMatchObject({ handler: "headers" })
    expect(handlers[1]).toMatchObject({ handler: "reverse_proxy" })
  })

  test("buildHandlers combined with extraHandlers: order is rate_limit → subroute → auth → extra → proxy", () => {
    const extraHandlers = [{ handler: "vars", variables: { test: "value" } }]
    const handlers = client.buildHandlers("localhost:3001", {
      rateLimit: { rps: 10 },
      ipAllowlist: ["192.168.0.0/24"],
      basicAuth: { user: "u", pass_hash: "h" },
      extraHandlers,
    })
    expect(handlers).toHaveLength(5)
    expect(handlers[0]).toMatchObject({ handler: "rate_limit" })
    expect(handlers[1]).toMatchObject({ handler: "subroute" })
    expect(handlers[2]).toMatchObject({ handler: "authentication" })
    expect(handlers[3]).toMatchObject({ handler: "vars" })
    expect(handlers[4]).toMatchObject({ handler: "reverse_proxy" })
  })

  test("upsertDns01TlsPolicy initializes missing TLS parents", async () => {
    const calls: MockRequest[] = []
    const existingConfig: CaddyConfig = {
      apps: { http: { servers: { srv0: { listen: [":80"], routes: [] } } } },
    }

    handler = (req) => {
      calls.push(req)
      if (req.method === "GET") return { status: 200, body: existingConfig }
      if (req.method === "PUT") return { status: 200, body: null }
      return { status: 405, body: null }
    }

    await client.upsertDns01TlsPolicy("app.example.com", "cloudflare", {
      api_token: "tok",
    })

    const put = calls.find((c) => c.method === "PUT")
    expect(put?.path).toBe("/config/apps/tls")
    expect(put?.body).toMatchObject({
      automation: { policies: [{ subjects: ["app.example.com"] }] },
    })
  })

  test("replaces a DNS policy once and preserves other subjects", async () => {
    const other = { subjects: ["other.example.test"] }
    const config = { apps: { tls: { automation: { policies: [other] } } } }
    const writes: MockRequest[] = []
    handler = (req) => {
      if (req.method === "GET") return { status: 200, body: config }
      writes.push(req)
      config.apps.tls.automation.policies = req.body as (typeof other)[]
      return { status: 200, body: null }
    }
    for (let i = 0; i < 2; i++) {
      await client.upsertDns01TlsPolicy("*.example.test", "cloudflare", {
        api_token: "mock",
        zone_id: "example",
      })
    }
    expect(writes).toHaveLength(1)
    expect(writes[0]?.method).toBe("PATCH")
    expect(writes[0]?.path).toBe("/config/apps/tls/automation/policies")
    expect(JSON.stringify(writes[0]?.body)).not.toContain("zone_id")
    expect(config.apps.tls.automation.policies[1]).toEqual(other)
  })

  test("upsertTcpProxy PUTs a layer4 server with proxy upstream", async () => {
    const calls: MockRequest[] = []
    const existingConfig: CaddyConfig = {
      apps: { http: { servers: { srv0: { listen: [":80"], routes: [] } } } },
    }

    handler = (req) => {
      calls.push(req)
      if (req.method === "GET") return { status: 200, body: existingConfig }
      if (req.method === "PUT") return { status: 200, body: null }
      return { status: 405, body: null }
    }

    await client.upsertTcpProxy({
      serverId: "db-proxy-1",
      listenPort: 16432,
      upstream: "db:5432",
    })

    const putPaths = calls.filter((c) => c.method === "PUT").map((c) => c.path)
    expect(putPaths).toContain("/config/apps/layer4")
    expect(putPaths).toContain("/config/apps/layer4/servers/db-proxy-1")
    const serverPut = calls.find(
      (c) => c.path === "/config/apps/layer4/servers/db-proxy-1"
    )
    expect(serverPut?.body).toMatchObject({
      listen: [":16432"],
      routes: [
        {
          "@id": "db-proxy-1",
          handle: [{ handler: "proxy", upstreams: [{ dial: ["db:5432"] }] }],
        },
      ],
    })
  })

  // Same contract as the real admin API: PUT creates and answers 409 on an
  // existing key, PATCH replaces and answers 404 on a missing one.
  function statefulCaddy(writes: MockRequest[]): { apps?: any } {
    const root: { config: any } = { config: {} }
    handler = (req) => {
      const keys = req.path.split("/").filter(Boolean)
      const last = keys.pop()!
      const parent = keys.reduce((node: any, key) => node?.[key], root)
      if (req.method === "GET") return { status: 200, body: parent?.[last] ?? null }
      writes.push(req)
      if (!parent) return { status: 500, body: { error: "invalid path" } }
      if (req.method === "PUT" && last in parent)
        return { status: 409, body: { error: `key already exists: ${last}` } }
      if (req.method === "PATCH" && !(last in parent))
        return { status: 404, body: { error: "key does not exist" } }
      parent[last] = req.body
      return { status: 200, body: null }
    }
    return root.config
  }

  test("concurrent http and layer4 bootstraps converge on an empty Caddy", async () => {
    const writes: MockRequest[] = []
    const config = statefulCaddy(writes)
    const other = new CaddyClient(`http://127.0.0.1:${server!.port}`)

    await Promise.all([
      client.ensureBootstrap(),
      client.ensureLayer4Bootstrap(),
      other.ensureBootstrap(),
      other.ensureLayer4Bootstrap(),
    ])

    expect(config.apps.http.servers.srv0.listen).toEqual([":80"])
    expect(config.apps.layer4).toEqual({ servers: {} })
  })

  test("upsertTcpProxy skips an identical proxy and replaces a changed one", async () => {
    const writes: MockRequest[] = []
    const config = statefulCaddy(writes)
    const proxy = { serverId: "db-1", listenPort: 16432, upstream: "db:5432" }

    expect(await client.upsertTcpProxy(proxy)).toBe(true)
    writes.length = 0
    expect(await client.upsertTcpProxy(proxy)).toBe(false)
    expect(writes).toHaveLength(0)
    expect(await client.upsertTcpProxy({ ...proxy, upstream: "db2:5432" })).toBe(true)
    expect(writes.map((w) => w.method)).toEqual(["PATCH"])
    expect(config.apps.layer4.servers["db-1"].routes[0].handle[0].upstreams).toEqual([
      { dial: ["db2:5432"] },
    ])
  })

  test("removeTcpProxy DELETEs the layer4 server path", async () => {
    const calls: MockRequest[] = []
    const existingConfig: CaddyConfig = {
      apps: {
        layer4: {
          servers: { "db-proxy-1": { listen: [":16432"], routes: [] } },
        },
      },
    }

    handler = (req) => {
      calls.push(req)
      if (req.method === "GET") return { status: 200, body: existingConfig }
      if (req.method === "DELETE") return { status: 200, body: null }
      return { status: 405, body: null }
    }

    await client.removeTcpProxy("db-proxy-1")

    const del = calls.find((c) => c.method === "DELETE")
    expect(del?.path).toBe("/config/apps/layer4/servers/db-proxy-1")
  })
})
