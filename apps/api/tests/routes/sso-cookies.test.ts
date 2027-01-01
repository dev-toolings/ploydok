// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, mock } from "bun:test"
import { memberships, projects, users, type Db } from "@ploydok/db"
import {
  ACCESS_COOKIE,
  REFRESH_COOKIE,
  shouldUseSecureCookies,
} from "../../src/auth/jwt"

mock.module("../../src/auth/sso", () => ({
  initOIDCClient: async () => ({ id: "oidc-client" }),
  generateAuthorizationUrl: () => ({
    authUrl: "https://idp.example/auth",
    codeVerifier: "verifier",
    state: "state-1",
  }),
  exchangeCodeForToken: async () => ({ email: "member@example.test" }),
  testOIDCConfig: async () => ({ ok: true }),
  getDecryptedSSOConfig: async () => ({
    issuer: "https://idp.example",
    clientId: "client",
    clientSecretDec: "secret",
    redirectUri: "https://app.example/callback",
    scopes: "openid email",
  }),
  validateSsoIssuer: async () => null,
}))

mock.module("../../src/auth/sessions", () => ({
  createSession: async () => ({
    sessionId: "sess-sso",
    refreshToken: "refresh-raw",
  }),
}))

const { createSSORouter } = await import("../../src/routes/sso")

function cookieDb(): Db {
  const project = { id: "org-1", slug: "acme" }
  const user = { id: "user-1", email: "member@example.test" }
  const membership = { user_id: user.id, org_id: project.id }
  return {
    select: () => ({
      from: (table: unknown) => ({
        where: () => ({
          limit: async () => {
            if (table === projects) return [project]
            if (table === users) return [user]
            if (table === memberships) return [membership]
            return []
          },
        }),
      }),
    }),
  } as unknown as Db
}

function assertCookieFlags(cookie: string) {
  expect(cookie).toContain("HttpOnly")
  expect(cookie).toContain("SameSite=Lax")
  if (shouldUseSecureCookies()) expect(cookie).toContain("Secure")
  else expect(cookie).not.toContain("Secure")
}

describe("SSO cookies", () => {
  it("sets the state cookie through buildCookieStr", async () => {
    const router = createSSORouter(cookieDb())
    const res = await router.request("/auth/sso/acme/login")
    expect(res.status).toBe(302)
    const cookie = res.headers.getSetCookie().join("\n")
    expect(cookie).toContain("ploydok_sso_state=")
    expect(cookie).toContain("Max-Age=300")
    assertCookieFlags(cookie)
  })

  it("issues access and sessionId:refreshToken cookies on callback", async () => {
    const router = createSSORouter(cookieDb())
    const stateCookie = encodeURIComponent(
      JSON.stringify({ codeVerifier: "verifier", state: "state-1" })
    )
    const res = await router.request(
      "/auth/sso/acme/callback?code=abc&state=state-1",
      { headers: { cookie: `ploydok_sso_state=${stateCookie}` } }
    )
    expect(res.status).toBe(302)
    const cookies = res.headers.getSetCookie()
    const access = cookies.find((value) =>
      value.startsWith(`${ACCESS_COOKIE}=`)
    )
    const refresh = cookies.find((value) =>
      value.startsWith(`${REFRESH_COOKIE}=`)
    )
    expect(access).toBeDefined()
    expect(refresh).toBeDefined()
    assertCookieFlags(access!)
    assertCookieFlags(refresh!)
    expect(decodeURIComponent(refresh!.split(";")[0]!.split("=")[1]!)).toBe(
      "sess-sso:refresh-raw"
    )
  })
})
