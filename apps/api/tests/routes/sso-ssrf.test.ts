// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, mock } from "bun:test"
import type { Db } from "@ploydok/db"

const getSSOConfigByOrgIdMock = mock(async () => ({
  id: "sso-1",
  org_id: "uuid-ent",
  issuer: "https://127.0.0.1/realms/acme",
  client_id: "client-id",
  client_secret_enc: Buffer.from("enc"),
  client_secret_nonce: Buffer.from("nonce"),
  redirect_uri: "https://app.example.com/callback",
  scopes: "openid email",
  enabled: true,
}))

mock.module("@ploydok/db/queries", () => ({
  getSSOConfigByOrgId: getSSOConfigByOrgIdMock,
  createSSOConfig: mock(async () => null),
  updateSSOConfig: mock(async () => null),
  deleteSSOConfig: mock(async () => true),
  hasRole: mock(async () => true),
  hasFeature: mock(async () => true),
  hasQuota: mock(async () => true),
  getOrgPlan: mock(async () => ({
    plan: { features: { sso: true }, quotas: {} },
  })),
}))

mock.module("../../src/github/app-credentials", () => ({
  encryptField: mock(async (plaintext: string) => ({
    enc: Buffer.from(`enc:${plaintext}`),
    nonce: Buffer.from("nonce"),
  })),
  decryptField: mock(async () => "client-secret"),
}))

const { createSSORouter } = await import("../../src/routes/sso")

function mockDb(): Db {
  return {
    select: () => {
      const chain = {
        from() {
          return chain
        },
        where() {
          return chain
        },
        limit: async () => [{ id: "uuid-ent", slug: "acme" }],
      }
      return chain
    },
    query: {
      projects: {
        findFirst: mock(async () => ({ id: "uuid-ent", slug: "acme" })),
      },
    },
  } as unknown as Db
}

describe("SSO SSRF refusals", () => {
  it("refuses unauthenticated login when the issuer is a private address", async () => {
    const router = createSSORouter(mockDb())
    const res = await router.request("/auth/sso/acme/login")
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({
      error: "URL points to a blocked private address",
    })
  })

  it("refuses unauthenticated login when the issuer is http", async () => {
    getSSOConfigByOrgIdMock.mockImplementationOnce(async () => ({
      id: "sso-1",
      org_id: "uuid-ent",
      issuer: "http://idp.example.com",
      client_id: "client-id",
      client_secret_enc: Buffer.from("enc"),
      client_secret_nonce: Buffer.from("nonce"),
      redirect_uri: "https://app.example.com/callback",
      scopes: "openid email",
      enabled: true,
    }))

    const router = createSSORouter(mockDb())
    const res = await router.request("/auth/sso/acme/login")
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({
      error: "SSO issuer must use https",
    })
  })
})
