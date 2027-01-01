// SPDX-License-Identifier: AGPL-3.0-only
import { beforeEach, describe, expect, it, mock } from "bun:test"
import { Hono } from "hono"
import type { Db } from "@ploydok/db"

const createCheckoutSession = mock(async () => "https://checkout.test/session")
const createPortalSession = mock(async () => "https://portal.test/session")
let stripeConfigured = true

mock.module("../../src/billing/stripe", () => ({
  stripeClient: {
    isConfigured: () => stripeConfigured,
    createCheckoutSession,
    createPortalSession,
  },
}))

const { createBillingRouter } = await import("../../src/routes/billing")

const fakeUser = {
  id: "user-1",
  email: "test@example.com",
  display_name: "Test User",
  session_id: "session-1",
}

const freePlan = {
  slug: "free",
  name: "Free",
  display_order: 0,
  price_monthly_cents: 0,
  features: {
    sso: false,
    whitelabel: false,
    caddy_override: false,
    audit_logs: true,
    s3_backups: true,
  },
  quotas: { apps_count: 3, services_count: 3, members_count: 3 },
  is_public: true,
  created_at: new Date("2026-08-21T09:49:04.760Z"),
  updated_at: new Date("2026-08-21T09:49:04.760Z"),
}

const freeSubscription = {
  id: "sub-1",
  org_id: "org-1",
  plan_slug: "free",
  status: "active" as const,
  stripe_customer_id: null,
  stripe_subscription_id: null,
  trial_ends_at: null,
  current_period_end: null,
  cancel_at_period_end: false,
  created_at: new Date("2026-08-21T09:49:04.760Z"),
  updated_at: new Date("2026-08-21T09:49:04.760Z"),
}

function fakeBillingDb(opts?: {
  org?: { id: string; slug: string } | null
  subscription?: typeof freeSubscription | null
}): Db {
  let subscription =
    opts && "subscription" in opts
      ? opts.subscription
      : { ...freeSubscription, stripe_customer_id: "cus_1" }

  return {
    query: {
      projects: {
        findFirst: async () =>
          opts && "org" in opts ? opts.org : { id: "org-1", slug: "acme" },
      },
      org_subscriptions: {
        findFirst: async () => subscription,
      },
      billing_plans: {
        findFirst: async () => freePlan,
      },
    },
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => [{ id: "mem-1" }],
        }),
      }),
    }),
    insert: () => ({
      values: (row: typeof freeSubscription) => ({
        returning: async () => {
          subscription = {
            ...freeSubscription,
            ...row,
            id: row.id ?? "sub-seeded",
          }
          return [subscription]
        },
      }),
    }),
  } as unknown as Db
}

function buildApp(db: Db) {
  const app = new Hono()
  app.use("*", async (c, next) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(c as any).set("user", fakeUser)
    await next()
  })
  app.route("/:orgSlug/billing", createBillingRouter(db))
  return app
}

describe("billing routes", () => {
  beforeEach(() => {
    stripeConfigured = true
    createCheckoutSession.mockClear()
    createPortalSession.mockClear()
    createCheckoutSession.mockResolvedValue("https://checkout.test/session")
    createPortalSession.mockResolvedValue("https://portal.test/session")
  })

  it("GET /current returns the full plan and subscription rows", async () => {
    const app = buildApp(fakeBillingDb())
    const res = await app.request("/acme/billing/current")
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      plan: { slug: string; display_order: number }
      subscription: { id: string; plan_slug: string }
    }
    expect(body.plan.slug).toBe("free")
    expect(body.plan.display_order).toBe(0)
    expect(body.subscription.id).toBe("sub-1")
    expect(body.subscription.plan_slug).toBe("free")
  })

  it("GET /current seeds a free subscription when the workspace has none", async () => {
    const app = buildApp(fakeBillingDb({ subscription: null }))
    const res = await app.request("/acme/billing/current")
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      plan: { slug: string }
      subscription: { plan_slug: string }
    }
    expect(body.plan.slug).toBe("free")
    expect(body.subscription.plan_slug).toBe("free")
  })

  it("POST /checkout returns 501 when Stripe is not configured", async () => {
    stripeConfigured = false
    const app = buildApp(fakeBillingDb())

    const res = await app.request("/acme/billing/checkout", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ planSlug: "pro" }),
    })

    expect(res.status).toBe(501)
    expect(createCheckoutSession).not.toHaveBeenCalled()
  })

  it("POST /checkout passes the real org slug to Stripe", async () => {
    const app = buildApp(fakeBillingDb())

    const res = await app.request("/acme/billing/checkout", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ planSlug: "pro" }),
    })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ url: "https://checkout.test/session" })
    expect(createCheckoutSession).toHaveBeenCalledTimes(1)
    const args = createCheckoutSession.mock.calls[0] as unknown[]
    expect(args[0]).toBe("org-1")
    expect(args[1]).toBe("acme")
    expect(args[1]).not.toBe("~")
    expect(args[2]).toBe("pro")
  })

  it("POST /portal passes the real org slug to Stripe", async () => {
    const app = buildApp(fakeBillingDb())

    const res = await app.request("/acme/billing/portal", {
      method: "POST",
    })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ url: "https://portal.test/session" })
    expect(createPortalSession).toHaveBeenCalledTimes(1)
    const args = createPortalSession.mock.calls[0] as unknown[]
    expect(args[0]).toBe("cus_1")
    expect(args[1]).toBe("acme")
    expect(args[1]).not.toBe("~")
  })
})
