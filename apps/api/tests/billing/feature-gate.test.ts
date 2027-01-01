// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, beforeEach, describe, it, expect, mock } from "bun:test"
import {
  apps,
  membership_invitations,
  memberships,
  services,
} from "@ploydok/db"
import {
  requireFeature,
  checkQuota,
  resolveOrganizationId,
  setBillingEnforcedForTests,
  assertOrgQuota,
  orgHasFeature,
} from "../../src/billing/feature-gate"
import type { Db } from "@ploydok/db"
import { createSSORouter } from "../../src/routes/sso"
import { createAppsProtectionRouter } from "../../src/routes/apps-protection"
import { appRouteMiddlewares } from "../../src/caddy/app-middlewares"
import { asUser } from "../helpers/as-user"

const ENTERPRISE_FEATURES = {
  sso: true,
  whitelabel: true,
  caddy_override: true,
  audit_logs: true,
  s3_backups: true,
}

const FREE_FEATURES = {
  sso: false,
  whitelabel: false,
  caddy_override: false,
  audit_logs: true,
  s3_backups: true,
}

const QUOTAS = {
  apps_count: 3,
  services_count: 3,
  members_count: 3,
}

function mockDb(opts: {
  project?: { id: string; slug: string } | null
  subscription?: { org_id: string; plan_slug: string } | null
  plan?: {
    slug: string
    features: Record<string, boolean>
    quotas: Record<string, number>
  } | null
}): Db {
  const project =
    opts.project === undefined ? { id: "uuid-ent", slug: "acme" } : opts.project
  const subscription =
    opts.subscription === undefined
      ? { org_id: "uuid-ent", plan_slug: "enterprise" }
      : opts.subscription
  const plan =
    opts.plan === undefined
      ? {
          slug: "enterprise",
          features: ENTERPRISE_FEATURES,
          quotas: QUOTAS,
        }
      : opts.plan

  return {
    query: {
      projects: {
        findFirst: mock(() => project),
      },
      org_subscriptions: {
        findFirst: mock(() => subscription),
      },
      billing_plans: {
        findFirst: mock(() => plan),
      },
    },
  } as unknown as Db
}

function mockContext(params: Record<string, string | undefined>) {
  const json = mock((data: unknown, options: unknown) => ({ data, options }))
  const c = {
    req: {
      param: mock((name: string) => params[name]),
    },
    json,
  } as any
  return { c, json }
}

describe("feature-gate", () => {
  beforeEach(() => {
    setBillingEnforcedForTests(true)
  })

  afterEach(() => {
    setBillingEnforcedForTests(undefined)
  })

  describe("resolveOrganizationId", () => {
    it("returns the id when a project exists with that id", async () => {
      const findFirst = mock(async () => ({ id: "uuid-ent", slug: "acme" }))
      const db = {
        query: { projects: { findFirst } },
      } as unknown as Db

      const id = await resolveOrganizationId(db, "uuid-ent")
      expect(id).toBe("uuid-ent")
      expect(findFirst).toHaveBeenCalledTimes(1)
    })

    it("falls back to slug when the id lookup misses", async () => {
      let calls = 0
      const findFirst = mock(async () => {
        calls += 1
        if (calls === 1) return null
        return { id: "uuid-ent", slug: "acme" }
      })
      const db = {
        query: { projects: { findFirst } },
      } as unknown as Db

      const id = await resolveOrganizationId(db, "acme")
      expect(id).toBe("uuid-ent")
      expect(findFirst).toHaveBeenCalledTimes(2)
    })

    it("returns null when neither id nor slug matches", async () => {
      const findFirst = mock(async () => null)
      const db = {
        query: { projects: { findFirst } },
      } as unknown as Db

      expect(await resolveOrganizationId(db, "missing")).toBeNull()
      expect(findFirst).toHaveBeenCalledTimes(2)
    })
  })

  describe("requireFeature middleware", () => {
    it("calls next() when a slug resolves to an org with the feature", async () => {
      const middleware = requireFeature(mockDb({}), "sso")
      const { c, json } = mockContext({ slug: "acme" })
      let nextCalled = false

      await middleware(c, async () => {
        nextCalled = true
      })

      expect(nextCalled).toBe(true)
      expect(json).not.toHaveBeenCalled()
    })

    it("calls next() when the identifier is already a project UUID", async () => {
      const middleware = requireFeature(mockDb({}), "sso")
      const { c, json } = mockContext({ slug: "uuid-ent" })
      let nextCalled = false

      await middleware(c, async () => {
        nextCalled = true
      })

      expect(nextCalled).toBe(true)
      expect(json).not.toHaveBeenCalled()
    })

    it("reads the orgSlug route param", async () => {
      const middleware = requireFeature(mockDb({}), "sso")
      const { c, json } = mockContext({ orgSlug: "acme" })
      let nextCalled = false

      await middleware(c, async () => {
        nextCalled = true
      })

      expect(nextCalled).toBe(true)
      expect(json).not.toHaveBeenCalled()
    })

    it("returns 403 when the resolved org's plan does not include the feature", async () => {
      const middleware = requireFeature(
        mockDb({
          subscription: { org_id: "uuid-ent", plan_slug: "free" },
          plan: {
            slug: "free",
            features: FREE_FEATURES,
            quotas: QUOTAS,
          },
        }),
        "sso"
      )
      const { c, json } = mockContext({ slug: "acme" })
      let nextCalled = false

      await middleware(c, async () => {
        nextCalled = true
      })

      expect(nextCalled).toBe(false)
      expect(json).toHaveBeenCalledWith(
        {
          error: "Feature sso is not available in your plan",
          feature: "sso",
        },
        { status: 403 }
      )
    })

    it("returns 404 when the slug does not match an organization", async () => {
      const middleware = requireFeature(
        mockDb({ project: null, subscription: null }),
        "sso"
      )
      const { c, json } = mockContext({ slug: "missing-org" })
      let nextCalled = false

      await middleware(c, async () => {
        nextCalled = true
      })

      expect(nextCalled).toBe(false)
      expect(json).toHaveBeenCalledWith(
        { error: "Organization not found" },
        { status: 404 }
      )
    })

    it("returns 400 when no organization identifier is present", async () => {
      const middleware = requireFeature(mockDb({}), "sso")
      const { c, json } = mockContext({})
      let nextCalled = false

      await middleware(c, async () => {
        nextCalled = true
      })

      expect(nextCalled).toBe(false)
      expect(json).toHaveBeenCalledWith(
        { error: "Missing organization identifier" },
        { status: 400 }
      )
    })
  })

  describe("checkQuota", () => {
    it("returns true when usage is below limit", async () => {
      const db = mockDb({
        subscription: null,
        plan: {
          slug: "free",
          features: FREE_FEATURES,
          quotas: QUOTAS,
        },
      })

      const result = await checkQuota(db, "org-123", "apps_count", 2)
      expect(result).toBe(true)
    })

    it("returns false when usage meets limit", async () => {
      const db = mockDb({
        subscription: null,
        plan: {
          slug: "free",
          features: FREE_FEATURES,
          quotas: QUOTAS,
        },
      })

      const result = await checkQuota(db, "org-123", "apps_count", 3)
      expect(result).toBe(false)
    })

    it("returns true when Stripe is not configured even at the free limit", async () => {
      setBillingEnforcedForTests(false)
      const db = mockDb({
        subscription: null,
        plan: {
          slug: "free",
          features: FREE_FEATURES,
          quotas: QUOTAS,
        },
      })

      expect(await checkQuota(db, "org-123", "apps_count", 3)).toBe(true)
    })
  })

  describe("Stripe-absent bypass", () => {
    it("lets requireFeature through when enforcement is off", async () => {
      setBillingEnforcedForTests(false)
      const middleware = requireFeature(
        mockDb({
          subscription: { org_id: "uuid-ent", plan_slug: "free" },
          plan: {
            slug: "free",
            features: FREE_FEATURES,
            quotas: QUOTAS,
          },
        }),
        "sso"
      )
      const { c, json } = mockContext({ slug: "acme" })
      let nextCalled = false

      await middleware(c, async () => {
        nextCalled = true
      })

      expect(nextCalled).toBe(true)
      expect(json).not.toHaveBeenCalled()
    })

    it("orgHasFeature is true without Stripe even on the free plan", async () => {
      setBillingEnforcedForTests(false)
      const db = mockDb({
        subscription: { org_id: "uuid-ent", plan_slug: "free" },
        plan: {
          slug: "free",
          features: FREE_FEATURES,
          quotas: QUOTAS,
        },
      })
      expect(await orgHasFeature(db, "uuid-ent", "sso")).toBe(true)
      expect(await orgHasFeature(db, "uuid-ent", "caddy_override")).toBe(true)
    })
  })
})

const FREE_PLAN_ROW = {
  slug: "free",
  features: FREE_FEATURES,
  quotas: QUOTAS,
}

function countDb(opts: {
  apps?: number
  services?: number
  members?: number
  invites?: number
}): Db {
  return {
    select: () => ({
      from: (table: unknown) => ({
        where: async () => {
          if (table === apps) return [{ n: opts.apps ?? 0 }]
          if (table === services) return [{ n: opts.services ?? 0 }]
          if (table === memberships) return [{ n: opts.members ?? 0 }]
          if (table === membership_invitations) return [{ n: opts.invites ?? 0 }]
          return [{ n: 0 }]
        },
      }),
    }),
    query: {
      org_subscriptions: {
        findFirst: mock(() => ({ org_id: "org-free", plan_slug: "free" })),
      },
      billing_plans: {
        findFirst: mock(() => FREE_PLAN_ROW),
      },
    },
  } as unknown as Db
}

describe("plan quotas", () => {
  beforeEach(() => {
    setBillingEnforcedForTests(true)
  })
  afterEach(() => {
    setBillingEnforcedForTests(undefined)
  })

  it("blocks a free org at the apps quota", async () => {
    const result = await assertOrgQuota(
      countDb({ apps: 3 }),
      "org-free",
      "apps_count"
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.status).toBe(402)
    expect(result.body.error.code).toBe("QUOTA_EXCEEDED")
    expect(result.body.error.quota).toBe("apps_count")
    expect(result.body.error.message).toContain("app limit")
  })

  it("blocks a free org at the services quota", async () => {
    const result = await assertOrgQuota(
      countDb({ services: 3 }),
      "org-free",
      "services_count"
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.body.error.quota).toBe("services_count")
  })

  it("blocks a free org at the members quota counting pending invites", async () => {
    const result = await assertOrgQuota(
      countDb({ members: 2, invites: 1 }),
      "org-free",
      "members_count"
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.body.error.quota).toBe("members_count")
    expect(result.body.error.usage).toBe(3)
  })

  it("allows a free org below the apps quota", async () => {
    const result = await assertOrgQuota(
      countDb({ apps: 2 }),
      "org-free",
      "apps_count"
    )
    expect(result.ok).toBe(true)
  })

  it("does not enforce quotas when Stripe is absent", async () => {
    setBillingEnforcedForTests(false)
    const result = await assertOrgQuota(
      countDb({ apps: 99 }),
      "org-free",
      "apps_count"
    )
    expect(result.ok).toBe(true)
  })
})

function ssoDb(plan: {
  slug: string
  features: Record<string, boolean>
  quotas: Record<string, number>
}): Db {
  const project = { id: "uuid-ent", slug: "acme" }
  return {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => [project],
        }),
      }),
    }),
    query: {
      projects: {
        findFirst: mock(() => project),
      },
      org_subscriptions: {
        findFirst: mock(() => ({ org_id: project.id, plan_slug: plan.slug })),
      },
      billing_plans: {
        findFirst: mock(() => plan),
      },
    },
  } as unknown as Db
}

describe("SSO login feature gate", () => {
  beforeEach(() => {
    setBillingEnforcedForTests(true)
  })
  afterEach(() => {
    setBillingEnforcedForTests(undefined)
  })

  it("refuses GET /auth/sso/:orgSlug/login without the sso feature", async () => {
    const router = createSSORouter(
      ssoDb({ slug: "free", features: FREE_FEATURES, quotas: QUOTAS })
    )
    const res = await router.request("/auth/sso/acme/login")
    expect(res.status).toBe(403)
    const body = (await res.json()) as { error?: string }
    expect(body.error).toBe("SSO is not available on this organization's plan")
  })

  it("refuses the SSO callback without the sso feature", async () => {
    const router = createSSORouter(
      ssoDb({ slug: "free", features: FREE_FEATURES, quotas: QUOTAS })
    )
    const res = await router.request(
      "/auth/sso/acme/callback?code=abc&state=xyz"
    )
    expect(res.status).toBe(403)
    const body = (await res.json()) as { error?: string }
    expect(body.error).toBe("SSO is not available on this organization's plan")
  })

  it("lets login proceed past the feature gate when Stripe is absent", async () => {
    setBillingEnforcedForTests(false)
    const router = createSSORouter(
      ssoDb({ slug: "free", features: FREE_FEATURES, quotas: QUOTAS })
    )
    const res = await router.request("/auth/sso/acme/login")
    // Feature gate is skipped; missing/disabled SSO config is the next check.
    expect(res.status).toBe(400)
    const body = (await res.json()) as { error?: string }
    expect(body.error).toBe(
      "SSO is not configured or enabled for this organization"
    )
  })
})

const extraHandlers = [
  { handler: "headers", response: { headers: { "X-Custom": ["test"] } } },
]

function protectionDb(planFeatures: Record<string, boolean>): Db {
  const app = {
    id: "app-1",
    project_id: "org-free",
    name: "Test",
    slug: "test",
    status: "running",
    protection_basic_auth_enabled: false,
    protection_basic_auth_user_enc: null,
    protection_basic_auth_user_nonce: null,
    protection_basic_auth_pass_enc: null,
    protection_basic_auth_pass_nonce: null,
    protection_ip_allowlist: null,
    protection_rate_limit_rps: null,
    caddy_extra_handlers: JSON.stringify(extraHandlers),
    domain: "app.example.com",
    container_id: "c1",
    healthcheck_port: 3000,
  }
  return {
    select: () => ({
      from: () => ({
        innerJoin: () => ({
          innerJoin: () => ({
            where: () => ({ limit: () => Promise.resolve([{ app }]) }),
          }),
          where: () => ({ limit: () => Promise.resolve([{ app }]) }),
        }),
        where: () => ({
          limit: () => Promise.resolve([app]),
        }),
      }),
    }),
    update: () => ({
      set: () => ({
        where: () => ({
          returning: () => Promise.resolve([app]),
        }),
      }),
    }),
    query: {
      org_subscriptions: {
        findFirst: mock(() => ({ org_id: "org-free", plan_slug: "free" })),
      },
      billing_plans: {
        findFirst: mock(() => ({
          slug: "free",
          features: planFeatures,
          quotas: QUOTAS,
        })),
      },
    },
  } as unknown as Db
}

describe("caddy_override gate", () => {
  beforeEach(() => {
    setBillingEnforcedForTests(true)
  })
  afterEach(() => {
    setBillingEnforcedForTests(undefined)
  })

  it("refuses PATCH extra handlers without caddy_override", async () => {
    const router = asUser(
      createAppsProtectionRouter(protectionDb(FREE_FEATURES))
    )
    const res = await router.request("/app-1/caddy-extra", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ handlers: extraHandlers }),
    })
    expect(res.status).toBe(403)
    const body = (await res.json()) as {
      error?: { code?: string; feature?: string }
    }
    expect(body.error?.code).toBe("FEATURE_NOT_AVAILABLE")
    expect(body.error?.feature).toBe("caddy_override")
  })

  it("does not apply stored extra handlers without caddy_override", async () => {
    const middlewares = await appRouteMiddlewares(
      protectionDb(FREE_FEATURES),
      "app-1"
    )
    expect(middlewares.extraHandlers).toBeUndefined()
  })

  it("applies stored extra handlers when Stripe is absent", async () => {
    setBillingEnforcedForTests(false)
    const middlewares = await appRouteMiddlewares(
      protectionDb(FREE_FEATURES),
      "app-1"
    )
    expect(middlewares.extraHandlers).toEqual(extraHandlers)
  })
})
