// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, mock } from "bun:test"
import * as queries from "@ploydok/db/queries"

let tokenScopes: string[] = []

const actual = { ...queries }
await mock.module("@ploydok/db/queries", () => ({
  ...actual,
  getActiveToken: async () => ({
    id: "tok_1",
    user_id: "user_1",
    bcrypt_hash: null,
    scopes: tokenScopes,
    kind: "api",
    org_id: null,
    app_ids: null,
  }),
  getUser: async () => ({
    id: "user_1",
    email: "dev@example.com",
    display_name: "Dev",
  }),
  updateTokenLastUsed: async () => {},
  insertAuditEntry: async () => {},
}))

const { app } = await import("../../src/app")
const { requireAuth } = await import("../../src/auth/middleware")
const { hasScopeGuard } = await import("../../src/auth/require-scope")

/**
 * Routes no API token may call, whatever its scopes. A new authenticated route
 * must either declare its scope with requireScope or be listed here.
 */
const SESSION_ONLY = [
  // The account itself: credentials, sessions, tokens, memberships by email.
  /^\w+ \/auth\//,
  /^\w+ \/api-tokens(\/|$)/,
  /^POST \/invitations\/accept$/,
  // The host: requireAdminSession or development helpers.
  /^\w+ \/debug\//,
  /^\w+ \/host-stats(\/|$)/,
  /^\w+ \/disk\//,
  /^\w+ \/admin\/(server-updates|deploy-capacity)$/,
  // Provider setup that starts or ends in a browser.
  /^GET \/github\/app\//,
  /^\w+ \/gitlab\/(config|connect|callback)$/,
  /^\w+ \/cloudflare\/oauth\//,
  // Interface state and payments.
  /^\w+ \/events(\/|$)/,
  /^\w+ \/orgs\/:orgSlug\/billing\//,
]

function samplePath(path: string): string {
  return path.replace(/:\w+(\{[^}]*\})?/g, "x")
}

function authenticatedRoutes() {
  const source = String(requireAuth({} as never))
  const seen = new Map<string, boolean>()
  for (const { method, path } of app.routes) {
    if (method === "ALL") continue
    const entries = app.router
      .match(method, samplePath(path))[0]
      .map(([entry]) => entry as unknown as [unknown, { handler: never }])
      .map(([, route]) => route)
    if (!entries.some(({ handler }) => String(handler) === source)) continue
    seen.set(`${method} ${path}`, hasScopeGuard(entries))
  }
  return [...seen].map(([route, scoped]) => ({ route, scoped }))
}

async function callWithToken(
  method: string,
  path: string,
  scopes: string[]
): Promise<{ status: number; code: string | undefined }> {
  tokenScopes = scopes
  const res = await app.request(path, {
    method,
    headers: {
      Authorization: "Bearer plk_live_test",
      Cookie: "csrf=test",
      "x-csrf-token": "test",
      "content-type": "application/json",
    },
    ...(method === "GET" ? {} : { body: "{}" }),
  })
  const body = (await res.json()) as { error?: { code?: string } }
  return { status: res.status, code: body.error?.code }
}

describe("API token access to the routes", () => {
  const routes = authenticatedRoutes()

  it("finds the authenticated routes", () => {
    expect(routes.length).toBeGreaterThan(200)
    expect(routes.some(({ scoped }) => scoped)).toBe(true)
  })

  it("has a scope or a session-only entry for every authenticated route", () => {
    const undeclared = routes
      .filter(({ scoped }) => !scoped)
      .map(({ route }) => route)
      .filter((route) => !SESSION_ONLY.some((entry) => entry.test(route)))
    expect(undeclared).toEqual([])
  })

  it.each([
    ["POST", "/auth/register/options"],
    ["DELETE", "/auth/passkeys/x"],
    ["DELETE", "/auth/totp"],
    ["PATCH", "/auth/totp/preferences"],
    ["GET", "/api-tokens"],
    ["POST", "/orgs/x/billing/checkout"],
  ])("refuses even a full-access token on %s %s", async (method, path) => {
    expect(await callWithToken(method, path, ["admin:*"])).toEqual({
      status: 403,
      code: "API_TOKEN_NOT_ALLOWED",
    })
  })

  it.each([
    ["GET", "/apps/x/files/content?path=/etc/hostname"],
    ["GET", "/apps/x/secrets"],
    ["POST", "/apps/x/secrets"],
    ["GET", "/apps/x/env"],
    ["PATCH", "/apps/x/env"],
    ["PATCH", "/apps/x/protection"],
    ["PATCH", "/apps/x/caddy-extra"],
    ["POST", "/apps/x/domains"],
    ["POST", "/orgs/x/scheduled-jobs"],
    ["POST", "/orgs/x/scheduled-jobs/x/run"],
    ["POST", "/orgs/x/members/invite"],
    ["GET", "/orgs/x/shared-env/x/env/reveal/KEY"],
  ])("refuses a read-only token on %s %s", async (method, path) => {
    expect(await callWithToken(method, path, ["apps:read"])).toEqual({
      status: 403,
      code: "FORBIDDEN",
    })
  })
})
