// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, beforeEach, expect, test } from "bun:test"
import type { apps, Db } from "@ploydok/db"
import { encryptField } from "../../src/github/app-credentials"
import { syncAppRoutes } from "../../src/caddy/app-routes"
import { CaddyClient } from "../../src/caddy/client"

let routes: Array<Record<string, any>>
let server: ReturnType<typeof Bun.serve>

// The parts of the Caddy Admin API that a route write uses.
beforeEach(() => {
  routes = []
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const { pathname } = new URL(req.url)
      if (pathname.startsWith("/id/")) {
        const route = routes.find((r) => r["@id"] === pathname.slice(4))
        return route ? Response.json(route) : new Response("", { status: 404 })
      }
      if (pathname.endsWith("/srv0/routes")) {
        if (req.method === "GET") return Response.json(routes)
        routes = (await req.json()) as typeof routes
        return new Response("")
      }
      if (req.method === "GET")
        return Response.json({
          apps: { http: { servers: { srv0: { listen: [":80"], routes } } } },
        })
      return new Response("")
    },
  })
})
afterEach(() => server.stop(true))

const dbWith = (app: object) =>
  ({
    select: () => ({
      from: (table: { protection_ip_allowlist?: unknown }) => ({
        where: () => {
          const rows = table.protection_ip_allowlist ? [app] : []
          return Object.assign(Promise.resolve(rows), {
            limit: () => Promise.resolve(rows),
          })
        },
      }),
    }),
  }) as unknown as Db

async function protectedApp(build_method: string) {
  const user = await encryptField("kim")
  const pass = await encryptField("s3cret")
  return {
    id: "a",
    domain: "a.localhost",
    build_method,
    static_spa_fallback: true,
    container_id: "blue",
    runtime_port: 80,
    protection_basic_auth_enabled: true,
    protection_basic_auth_user_enc: user.enc,
    protection_basic_auth_user_nonce: user.nonce,
    protection_basic_auth_pass_enc: pass.enc,
    protection_basic_auth_pass_nonce: pass.nonce,
    protection_ip_allowlist: ["203.0.113.9/32"],
    protection_rate_limit_rps: 5,
    caddy_extra_handlers: null,
    cdn_mode: "external",
    cdn_headers: '{"Cache-Control":"public"}',
  } as unknown as typeof apps.$inferSelect
}

const handlers = () => routes[0]!.handle.map((h: any) => h.handler)

for (const kind of ["dockerfile", "static"]) {
  test(`saving the CDN of a ${kind} app keeps its protection`, async () => {
    const app = await protectedApp(kind)
    const caddy = new CaddyClient(server.url.origin)
    if (kind === "static") routes.push({ "@id": "ploydok-a", match: [{ host: ["a.localhost"] }] })
    await syncAppRoutes(dbWith(app), app, caddy)
    const found = handlers()
    const end = found.indexOf(kind === "static" ? "headers" : "reverse_proxy")
    for (const guard of ["rate_limit", "subroute", "authentication"]) {
      expect(found.indexOf(guard)).toBeGreaterThanOrEqual(0)
      expect(found.indexOf(guard)).toBeLessThan(end)
    }
    // A second write must be identical, or every reconciliation reloads Caddy.
    const first = JSON.stringify(routes)
    await syncAppRoutes(dbWith(app), app, caddy)
    expect(JSON.stringify(routes)).toBe(first)
  })
}
