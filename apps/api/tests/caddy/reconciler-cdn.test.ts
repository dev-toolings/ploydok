// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, test } from "bun:test"
import { applyCdnHandlers, type CdnAppConfig } from "../../src/caddy/reconciler.js"
import type { CaddyRoute, CaddyHandler } from "../../src/caddy/types.js"

function createTestRoute(): CaddyRoute {
  return {
    "@id": "test-route",
    match: [{ host: ["example.test.local"] }],
    handle: [
      {
        handler: "rate_limit",
        rate_limits: {
          default: {
            key: "{http.vars.client_ip}",
            window: "1s",
            max_events: 10,
          },
        },
      },
      {
        handler: "reverse_proxy",
        upstreams: [{ dial: "ploydok-app-test:3000" }],
      },
    ],
    terminal: true,
  }
}

describe("applyCdnHandlers", () => {
  test("mode off returns route unchanged", () => {
    const config: CdnAppConfig = {
      cdn_mode: "off",
      cdn_cache_ttl_s: 300,
      cdn_cache_paths: [],
      cdn_compression: false,
      cdn_image_optim: false,
      cdn_headers: null,
      cdn_external_provider: null,
    }

    const route = createTestRoute()
    const result = applyCdnHandlers(config, route)

    expect(result).toEqual(route)
  })

  test("internal mode adds cache handler before reverse_proxy", () => {
    const config: CdnAppConfig = {
      cdn_mode: "internal",
      cdn_cache_ttl_s: 300,
      cdn_cache_paths: ["/assets/*"],
      cdn_compression: false,
      cdn_image_optim: false,
      cdn_headers: null,
      cdn_external_provider: null,
    }

    const route = createTestRoute()
    const result = applyCdnHandlers(config, route)

    const handlers = result.handle as Array<Record<string, unknown>>
    const cacheIndex = handlers.findIndex((h) =>
      JSON.stringify(h).includes('"handler":"cache"')
    )
    const reverseProxyIndex = handlers.findIndex(
      (h) => h.handler === "reverse_proxy"
    )

    expect(cacheIndex).toBeGreaterThan(-1)
    expect(reverseProxyIndex).toBeGreaterThan(-1)
    expect(cacheIndex).toBeLessThan(reverseProxyIndex)
  })

  test("compression adds encode handler", () => {
    const config: CdnAppConfig = {
      cdn_mode: "internal",
      cdn_cache_ttl_s: 300,
      cdn_cache_paths: [],
      cdn_compression: true,
      cdn_image_optim: false,
      cdn_headers: null,
      cdn_external_provider: null,
    }

    const route = createTestRoute()
    const result = applyCdnHandlers(config, route)

    const handlers = result.handle as Array<Record<string, unknown>>
    const encodeHandler = handlers.find((h) => h.handler === "encode")
    expect(encodeHandler).toBeDefined()
    expect(encodeHandler?.encodings).toEqual({ br: {}, zstd: {}, gzip: {} })
  })

  test("image_optim adds image_filter handler for static routes", () => {
    const config: CdnAppConfig = {
      cdn_mode: "internal",
      cdn_cache_ttl_s: 300,
      cdn_cache_paths: [],
      cdn_compression: false,
      cdn_image_optim: true,
      cdn_headers: null,
      cdn_external_provider: null,
    }

    const route = createTestRoute()
    const result = applyCdnHandlers(config, route, {
      staticRoot: "/var/lib/ploydok/static/app/current",
    })

    const handlers = result.handle as Array<Record<string, unknown>>
    const imageFilterSubroute = handlers.find((h) => {
      if (h.handler !== "subroute") return false
      const routes = h.routes as Array<{ handle?: Array<{ handler?: string }> }>
      return routes.some((r) =>
        r.handle?.some((handler) => handler.handler === "image_filter")
      )
    })
    expect(imageFilterSubroute).toBeDefined()
  })

  test("image_optim + compression adds both with proper order for static routes", () => {
    const config: CdnAppConfig = {
      cdn_mode: "internal",
      cdn_cache_ttl_s: 300,
      cdn_cache_paths: [],
      cdn_compression: true,
      cdn_image_optim: true,
      cdn_headers: null,
      cdn_external_provider: null,
    }

    const route = createTestRoute()
    const result = applyCdnHandlers(config, route, {
      staticRoot: "/var/lib/ploydok/static/app/current",
    })

    const handlers = result.handle as Array<Record<string, unknown>>
    const imageOptimIndex = handlers.findIndex((h) => h.handler === "subroute")
    const encodeIndex = handlers.findIndex((h) => h.handler === "encode")

    expect(imageOptimIndex).toBeGreaterThan(-1)
    expect(encodeIndex).toBeGreaterThan(-1)
    expect(imageOptimIndex).toBeLessThan(encodeIndex)
  })

  test("headers are added for internal mode", () => {
    const config: CdnAppConfig = {
      cdn_mode: "internal",
      cdn_cache_ttl_s: 300,
      cdn_cache_paths: [],
      cdn_compression: false,
      cdn_image_optim: false,
      cdn_headers: '{"X-Custom": "value", "Cache-Control": "public"}',
      cdn_external_provider: null,
    }

    const route = createTestRoute()
    const result = applyCdnHandlers(config, route)

    const handlers = result.handle as Array<Record<string, unknown>>
    const headersHandler = handlers.find((h) => h.handler === "headers")
    expect(headersHandler).toBeDefined()
    expect(headersHandler?.response).toEqual({
      deferred: true,
      set: { "X-Custom": ["value"], "Cache-Control": ["public"] },
    })
  })

  test("invalid headers JSON is silently ignored", () => {
    const config: CdnAppConfig = {
      cdn_mode: "internal",
      cdn_cache_ttl_s: 300,
      cdn_cache_paths: [],
      cdn_compression: false,
      cdn_image_optim: false,
      cdn_headers: "{invalid json",
      cdn_external_provider: null,
    }

    const route = createTestRoute()
    const result = applyCdnHandlers(config, route)

    const handlers = result.handle as Array<Record<string, unknown>>
    const headersHandler = handlers.find((h) => h.handler === "headers")
    expect(headersHandler).toBeUndefined()
  })

  test("external mode ignores cache handlers", () => {
    const config: CdnAppConfig = {
      cdn_mode: "external",
      cdn_cache_ttl_s: 300,
      cdn_cache_paths: [],
      cdn_compression: false,
      cdn_image_optim: false,
      cdn_headers: null,
      cdn_external_provider: "cloudflare",
    }

    const route = createTestRoute()
    const result = applyCdnHandlers(config, route)

    expect(result).toEqual(route)
  })

  test("cache_ttl_s=0 disables caching", () => {
    const config: CdnAppConfig = {
      cdn_mode: "internal",
      cdn_cache_ttl_s: 0,
      cdn_cache_paths: [],
      cdn_compression: false,
      cdn_image_optim: false,
      cdn_headers: null,
      cdn_external_provider: null,
    }

    const route = createTestRoute()
    const result = applyCdnHandlers(config, route)

    const handlers = result.handle as Array<Record<string, unknown>>
    const cacheHandler = handlers.find((h) => h.handler === "cache")
    expect(cacheHandler).toBeUndefined()
  })

  test("preserves middleware order (rate_limit before cache)", () => {
    const config: CdnAppConfig = {
      cdn_mode: "internal",
      cdn_cache_ttl_s: 300,
      cdn_cache_paths: ["/assets/*"],
      cdn_compression: false,
      cdn_image_optim: false,
      cdn_headers: null,
      cdn_external_provider: null,
    }

    const route = createTestRoute()
    const result = applyCdnHandlers(config, route)

    const handlers = result.handle as Array<Record<string, unknown>>
    const rateLimitIndex = handlers.findIndex((h) => h.handler === "rate_limit")
    const cacheIndex = handlers.findIndex((h) =>
      JSON.stringify(h).includes('"handler":"cache"')
    )

    expect(rateLimitIndex).toBeLessThan(cacheIndex)
  })

  const cached = (over: Partial<CdnAppConfig>) =>
    JSON.stringify(
      applyCdnHandlers(
        {
          cdn_mode: "internal",
          cdn_cache_ttl_s: 300,
          cdn_cache_paths: ["/*"],
          cdn_compression: false,
          cdn_image_optim: false,
          cdn_headers: null,
          cdn_external_provider: null,
          ...over,
        },
        createTestRoute()
      )
    )

  test("caches nothing without a path", () => {
    expect(cached({ cdn_cache_paths: [] })).not.toContain('"cache"')
    expect(cached({ cdn_cache_paths: null })).not.toContain('"cache"')
  })

  test("puts the ttl where the cache module reads it", () => {
    expect(cached({ cdn_cache_ttl_s: 45 })).toContain(
      '{"handler":"cache","Configuration":{"DefaultCache":{"ttl":"45s"}}}'
    )
  })

  test("caches a request with a cookie only for a static file, never a Set-Cookie answer", () => {
    const result = JSON.parse(cached({})) as {
      handle: Array<{
        routes?: Array<{
          match: Array<{ path_regexp?: { pattern: string }; header?: unknown }>
          handle: unknown[]
        }>
      }>
    }
    const route = result.handle.find((h) => h.routes)!.routes![0]!
    expect(route.match[0]!.header).toEqual({ Cookie: null })
    const pattern = new RegExp(
      route.match[1]!.path_regexp!.pattern.replace("(?i)", ""),
      "i"
    )
    expect(pattern.test("/assets/app.JS")).toBe(true)
    expect(pattern.test("/dashboard")).toBe(false)
    expect(pattern.test("/report.html")).toBe(false)
    expect(route.handle[1]).toMatchObject({
      response: {
        require: { headers: { "Set-Cookie": ["*"] } },
        set: { "Cache-Control": ["private, no-store"] },
      },
    })
  })
})
