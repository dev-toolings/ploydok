// SPDX-License-Identifier: AGPL-3.0-only
import type { MiddlewareHandler } from "hono"
import { and, eq, gt, isNotNull, isNull, sql } from "drizzle-orm"
import type { Db } from "@ploydok/db"
import {
  apps,
  billing_plans,
  membership_invitations,
  memberships,
  projects,
  services,
} from "@ploydok/db"
import { getOrgPlan, hasFeature, hasQuota } from "@ploydok/db/queries"
import type { FeatureKey, QuotaKey } from "@ploydok/shared"
import { env } from "../env"

/**
 * Plan quotas and paid features apply only when Stripe is configured.
 *
 * This is a self-hosted PaaS. New orgs are seeded on the free plan, whose
 * quotas are 3 apps / 3 services / 3 members. Without STRIPE_SECRET_KEY the
 * instance cannot sell an upgrade, so locking it to those free-plan limits
 * would break a Stripe-less install. When the key is absent, keep unlimited
 * self-hosted behavior. When Stripe is configured, enforce the org's current
 * plan.
 */
let billingEnforcedOverride: boolean | undefined

/** Tests toggle enforcement without mutating process env. */
export function setBillingEnforcedForTests(value: boolean | undefined): void {
  billingEnforcedOverride = value
}

export function isBillingEnforced(): boolean {
  if (billingEnforcedOverride !== undefined) return billingEnforcedOverride
  return Boolean(env.STRIPE_SECRET_KEY)
}

/**
 * Feature check that honors the Stripe-absent bypass.
 * Call this from routes instead of `hasFeature` directly.
 */
export async function orgHasFeature(
  db: Db,
  orgId: string,
  feature: FeatureKey
): Promise<boolean> {
  if (!isBillingEnforced()) return true
  return hasFeature(db, orgId, feature)
}

/**
 * Resolve a route identifier (project UUID or slug) to `projects.id`.
 * `org_subscriptions.org_id` is the UUID, never a slug.
 */
export async function resolveOrganizationId(
  db: Db,
  identifier: string
): Promise<string | null> {
  const byId = await db.query.projects.findFirst({
    where: eq(projects.id, identifier),
  })
  if (byId) {
    return byId.id
  }

  const bySlug = await db.query.projects.findFirst({
    where: eq(projects.slug, identifier),
  })
  return bySlug?.id ?? null
}

/**
 * Middleware that checks if an organization has a feature enabled.
 * Reads `slug`, `orgSlug`, or `orgId` from the route and resolves to
 * `projects.id` before consulting the subscription.
 *
 * Returns 404 if the organization does not exist, 403 if the feature
 * is not included in the org's plan.
 */
export function requireFeature(db: Db, feature: FeatureKey): MiddlewareHandler {
  return async (c, next) => {
    const orgIdentifier =
      c.req.param("slug") || c.req.param("orgId") || c.req.param("orgSlug")

    if (!orgIdentifier) {
      return c.json(
        { error: "Missing organization identifier" },
        { status: 400 }
      )
    }

    const orgId = await resolveOrganizationId(db, orgIdentifier)
    if (!orgId) {
      return c.json({ error: "Organization not found" }, { status: 404 })
    }

    const hasAccess = await orgHasFeature(db, orgId, feature)

    if (!hasAccess) {
      return c.json(
        {
          error: `Feature ${feature} is not available in your plan`,
          feature,
        },
        { status: 403 }
      )
    }

    await next()
  }
}

/**
 * Check if an organization is within quota for a specific limit.
 *
 * @param db Database instance
 * @param orgId Organization ID
 * @param quota Quota key to check
 * @param currentUsage Current usage count (caller's responsibility to count)
 * @returns true if organization is within quota, false otherwise
 */
export async function checkQuota(
  db: Db,
  orgId: string,
  quota: QuotaKey,
  currentUsage: number
): Promise<boolean> {
  if (!isBillingEnforced()) return true
  return hasQuota(db, orgId, quota, currentUsage)
}

const QUOTA_MESSAGES: Record<QuotaKey, (limit: number) => string> = {
  apps_count: (limit) =>
    `This organization has reached the app limit (${limit}) for its current plan.`,
  services_count: (limit) =>
    `This organization has reached the service limit (${limit}) for its current plan.`,
  members_count: (limit) =>
    `This organization has reached the member seat limit (${limit}) for its current plan.`,
}

export type QuotaExceededBody = {
  error: {
    code: "QUOTA_EXCEEDED"
    message: string
    quota: QuotaKey
    limit: number
    usage: number
  }
}

export type QuotaCheck =
  | { ok: true }
  | { ok: false; status: 402; body: QuotaExceededBody }

export class QuotaExceededError extends Error {
  readonly code = "QUOTA_EXCEEDED" as const
  readonly status = 402 as const
  readonly body: QuotaExceededBody

  constructor(body: QuotaExceededBody) {
    super(body.error.message)
    this.name = "QuotaExceededError"
    this.body = body
  }
}

async function countRows(
  db: Db,
  query: Promise<Array<{ n: number }>>
): Promise<number> {
  const [row] = await query
  return Number(row?.n ?? 0)
}

export async function countOrgApps(db: Db, orgId: string): Promise<number> {
  return countRows(
    db,
    db
      .select({ n: sql<number>`count(*)::int` })
      .from(apps)
      .where(eq(apps.project_id, orgId))
  )
}

export async function countOrgServices(db: Db, orgId: string): Promise<number> {
  return countRows(
    db,
    db
      .select({ n: sql<number>`count(*)::int` })
      .from(services)
      .where(eq(services.project_id, orgId))
  )
}

/**
 * Seats = accepted memberships + pending (unexpired, unaccepted) invitations.
 * A pending invite already occupies a seat so the org cannot over-invite.
 */
export async function countOrgSeats(db: Db, orgId: string): Promise<number> {
  const members = await countRows(
    db,
    db
      .select({ n: sql<number>`count(*)::int` })
      .from(memberships)
      .where(
        and(eq(memberships.org_id, orgId), isNotNull(memberships.accepted_at))
      )
  )
  const pending = await countRows(
    db,
    db
      .select({ n: sql<number>`count(*)::int` })
      .from(membership_invitations)
      .where(
        and(
          eq(membership_invitations.org_id, orgId),
          isNull(membership_invitations.accepted_at),
          gt(membership_invitations.expires_at, new Date())
        )
      )
  )
  return members + pending
}

async function currentUsageFor(
  db: Db,
  orgId: string,
  quota: QuotaKey
): Promise<number> {
  if (quota === "apps_count") return countOrgApps(db, orgId)
  if (quota === "services_count") return countOrgServices(db, orgId)
  return countOrgSeats(db, orgId)
}

async function quotaLimit(
  db: Db,
  orgId: string,
  quota: QuotaKey
): Promise<number | undefined> {
  const result = await getOrgPlan(db, orgId)
  if (result) {
    const quotas = result.plan.quotas as Record<string, number>
    return quotas[quota]
  }
  const freePlan = await db.query.billing_plans.findFirst({
    where: eq(billing_plans.slug, "free"),
  })
  if (!freePlan) return undefined
  const quotas = freePlan.quotas as Record<string, number>
  return quotas[quota]
}

/**
 * Count current usage and refuse the create when the plan quota is exhausted.
 * Quota 0 means unlimited (`hasQuota`). No-op when Stripe is not configured.
 */
export async function assertOrgQuota(
  db: Db,
  orgId: string,
  quota: QuotaKey
): Promise<QuotaCheck> {
  if (!isBillingEnforced()) return { ok: true }

  const usage = await currentUsageFor(db, orgId, quota)
  if (await checkQuota(db, orgId, quota, usage)) return { ok: true }

  const limit = (await quotaLimit(db, orgId, quota)) ?? 0
  return {
    ok: false,
    status: 402,
    body: {
      error: {
        code: "QUOTA_EXCEEDED",
        message: QUOTA_MESSAGES[quota](limit),
        quota,
        limit,
        usage,
      },
    },
  }
}

export function featureUnavailableBody(feature: FeatureKey): {
  error: { code: "FEATURE_NOT_AVAILABLE"; message: string; feature: FeatureKey }
} {
  return {
    error: {
      code: "FEATURE_NOT_AVAILABLE",
      message: `Feature ${feature} is not available in your plan`,
      feature,
    },
  }
}
