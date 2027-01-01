// SPDX-License-Identifier: AGPL-3.0-only
import { beforeEach, describe, expect, it, mock } from "bun:test"
import { Hono } from "hono"
import type { Db } from "@ploydok/db"
import type { AuthUser } from "../../src/auth/middleware"

type OrgRole = "owner" | "admin" | "member"

let currentRole: OrgRole = "admin"

mock.module("../../src/billing/stripe", () => ({
  stripeClient: {
    isConfigured: () => true,
    createCheckoutSession: async () => "https://checkout.test/session",
    createPortalSession: async () => "https://portal.test/session",
  },
}))

mock.module("@ploydok/db/queries", () => ({
  hasRole: async (_db: Db, _orgId: string, _userId: string, roles: string[]) =>
    roles.includes(currentRole),
  getOrgPlan: async () => ({
    plan: { slug: "pro", features: { sso: true } },
  }),
  setOrgSubscription: async () => undefined,
  getSSOConfigByOrgId: async () => null,
  createSSOConfig: async () => undefined,
  updateSSOConfig: async () => undefined,
  deleteSSOConfig: async () => undefined,
  hasFeature: async () => true,
  hasQuota: async () => true,
}))

const { createBillingRouter } = await import("../../src/routes/billing")
const { createSSORouter } = await import("../../src/routes/sso")

const fakeUser: AuthUser = {
  id: "user-1",
  email: "user@example.com",
  display_name: "User",
  session_id: "session-1",
}

function billingDb(): Db {
  return {
    query: {
      projects: {
        findFirst: async () => ({ id: "org-1", slug: "acme" }),
      },
      org_subscriptions: {
        findFirst: async () => ({ stripe_customer_id: "cus_1" }),
      },
    },
  } as unknown as Db
}

function ssoDb(): Db {
  const chain = {
    from() {
      return chain
    },
    where() {
      return chain
    },
    limit: async () => [{ id: "org-1", slug: "acme" }],
  }
  return {
    query: {
      projects: {
        findFirst: async () => ({ id: "org-1", slug: "acme" }),
      },
      org_subscriptions: {
        findFirst: async () => ({ org_id: "org-1", plan_slug: "enterprise" }),
      },
      billing_plans: {
        findFirst: async () => ({
          slug: "enterprise",
          features: { sso: true },
        }),
      },
    },
    select: () => chain,
  } as unknown as Db
}

describe("org admin owner-only gates", () => {
  beforeEach(() => {
    currentRole = "admin"
  })

  it("returns 403 when an admin hits billing", async () => {
    const app = new Hono<{ Variables: { user: AuthUser } }>()
    app.use("*", async (c, next) => {
      c.set("user", fakeUser)
      await next()
    })
    app.route("/:orgSlug/billing", createBillingRouter(billingDb()))

    const checkout = await app.request("/acme/billing/checkout", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ planSlug: "pro" }),
    })
    const current = await app.request("/acme/billing/current")

    expect(checkout.status).toBe(403)
    expect(current.status).toBe(403)
  })

  it("returns 403 when an admin reads or writes SSO config", async () => {
    const app = new Hono<{ Variables: { user: AuthUser } }>()
    app.use("*", async (c, next) => {
      c.set("user", fakeUser)
      await next()
    })
    app.route("/", createSSORouter(ssoDb()))

    const read = await app.request("/orgs/acme/sso-configs")
    const write = await app.request("/orgs/acme/sso-configs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        issuer: "https://idp.example.test",
        client_id: "client",
        client_secret: "secret",
        redirect_uri: "https://app.example.test/callback",
      }),
    })

    expect(read.status).toBe(403)
    expect(write.status).toBe(403)
  })
})
