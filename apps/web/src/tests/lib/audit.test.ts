// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, test } from "bun:test"
import {
  computeRangeBounds,
  isRangeBeyondRetention,
  normalizeAuditSearch,
} from "../../lib/audit"
import {
  formatExactTimestamp,
  getActorInitials,
  getAuditTargetUrl,
} from "../../components/audit/audit-format"
import {
  mergeOptions,
  normalizeActionPrefix,
} from "../../components/audit/AuditFilterBar"

describe("normalizeAuditSearch", () => {
  test("drops empty and invalid values", () => {
    expect(
      normalizeAuditSearch({
        q: "   ",
        range: "invalid",
        actionPrefix: "",
        targetType: 123,
        userId: null,
        outcome: "bogus",
        eventId: -5,
      })
    ).toEqual({})
  })

  test("preserves valid search parameters and trims whitespace", () => {
    expect(
      normalizeAuditSearch({
        q: "  secret.updated  ",
        range: "7d",
        actionPrefix: "secret.",
        targetType: "app",
        userId: "user-123",
        outcome: "denied",
        eventId: "42",
      })
    ).toEqual({
      q: "secret.updated",
      range: "7d",
      actionPrefix: "secret.",
      targetType: "app",
      userId: "user-123",
      outcome: "denied",
      eventId: 42,
    })
  })

  test("rejects non-integer eventId", () => {
    expect(normalizeAuditSearch({ eventId: "3.14" })).toEqual({})
    expect(normalizeAuditSearch({ eventId: 0 })).toEqual({})
  })
})

describe("computeRangeBounds", () => {
  const now = new Date("2027-01-31T12:00:00.000Z")

  test("computes expected ISO offsets for presets", () => {
    expect(computeRangeBounds("24h", now)).toEqual({
      from: "2027-01-30T12:00:00.000Z",
    })
    expect(computeRangeBounds("7d", now)).toEqual({
      from: "2027-01-24T12:00:00.000Z",
    })
    expect(computeRangeBounds("30d", now)).toEqual({
      from: "2027-01-01T12:00:00.000Z",
    })
    expect(computeRangeBounds("90d", now)).toEqual({
      from: "2026-11-02T12:00:00.000Z",
    })
  })

  test("returns empty bounds for all", () => {
    expect(computeRangeBounds("all", now)).toEqual({})
  })
})

describe("isRangeBeyondRetention", () => {
  test("always returns true for all", () => {
    expect(isRangeBeyondRetention("all", 365)).toBe(true)
    expect(isRangeBeyondRetention("all", 30)).toBe(true)
  })

  test("checks 90d and 30d against retentionDays", () => {
    expect(isRangeBeyondRetention("90d", 30)).toBe(true)
    expect(isRangeBeyondRetention("90d", 90)).toBe(false)
    expect(isRangeBeyondRetention("30d", 14)).toBe(true)
    expect(isRangeBeyondRetention("30d", 30)).toBe(false)
    expect(isRangeBeyondRetention("7d", 30)).toBe(false)
    expect(isRangeBeyondRetention("24h", 30)).toBe(false)
  })
})

describe("getAuditTargetUrl", () => {
  test("returns null when target is deleted", () => {
    expect(
      getAuditTargetUrl(
        "acme",
        { type: "app", id: "app-1", name: "Web", slug: "web", exists: false },
        "app",
        "app-1"
      )
    ).toBeNull()
  })

  test("maps known target types to org routes", () => {
    expect(
      getAuditTargetUrl(
        "acme",
        { type: "app", id: "app-1", name: "Web", slug: "web", exists: true },
        "app",
        "app-1"
      )
    ).toBe("/orgs/acme/apps/app-1")

    expect(
      getAuditTargetUrl(
        "acme",
        { type: "secret", id: "app-2", name: "API", slug: "api", exists: true },
        "secret",
        "app-2"
      )
    ).toBe("/orgs/acme/apps/app-2")

    expect(
      getAuditTargetUrl(
        "acme",
        { type: "service", id: "svc-1", name: "Redis", slug: "redis", exists: true },
        "service",
        "svc-1"
      )
    ).toBe("/orgs/acme/services/svc-1")

    expect(
      getAuditTargetUrl(
        "acme",
        { type: "database", id: "db-1", name: "Main", slug: null, exists: true },
        "database",
        "db-1"
      )
    ).toBe("/orgs/acme/databases/db-1")

    expect(
      getAuditTargetUrl(
        "acme",
        { type: "cloudflare_connection", id: "org-1", name: "Acme", slug: "acme", exists: true },
        "cloudflare_connection",
        "org-1"
      )
    ).toBe("/orgs/acme/cloudflare")

    expect(
      getAuditTargetUrl(
        "acme",
        { type: "github_installation", id: "inst-1", name: "acme", slug: null, exists: true },
        "github_installation",
        "inst-1"
      )
    ).toBe("/orgs/acme/settings/github")

    expect(
      getAuditTargetUrl(
        "acme",
        { type: "github_app", id: "singleton", name: "Ploydok", slug: "ploydok", exists: true },
        "github_app",
        "singleton"
      )
    ).toBe("/settings/git-providers")

    expect(
      getAuditTargetUrl(
        "acme",
        { type: "api_token", id: "tok-1", name: "CI", slug: null, exists: true },
        "api_token",
        "tok-1"
      )
    ).toBe("/settings/access-tokens")

    expect(
      getAuditTargetUrl(
        "acme",
        { type: "organization", id: "org-1", name: "Acme", slug: "acme", exists: true },
        "organization",
        "org-1"
      )
    ).toBeNull()
  })
})

describe("getActorInitials", () => {
  test("handles system actor, full name, single name, and email fallback", () => {
    expect(getActorInitials(null)).toBe("SY")
    expect(
      getActorInitials({ id: "1", name: "Jane Doe", email: "jane@example.com" })
    ).toBe("JD")
    expect(
      getActorInitials({ id: "2", name: "Alice", email: "alice@example.com" })
    ).toBe("AL")
    expect(
      getActorInitials({ id: "3", name: null, email: "bob@example.com" })
    ).toBe("BO")
  })
})

describe("formatExactTimestamp", () => {
  test("formats local timestamp with timezone and UTC timestamp", () => {
    const date = new Date("2027-01-01T15:30:45.000Z")
    const result = formatExactTimestamp(date, "en-US")
    expect(result.utc).toBe("2027-01-01 15:30:45 UTC")
    expect(result.local.length).toBeGreaterThan(0)
    expect(result.tz.length).toBeGreaterThan(0)
    expect(result.local).toContain(result.tz)
  })
})

describe("mergeOptions with normalizeActionPrefix", () => {
  test("deduplicates prefixes with and without trailing dots", () => {
    expect(
      mergeOptions(
        ["app.", "secret."],
        ["app", "app.", "secret", "custom", "custom."],
        normalizeActionPrefix
      )
    ).toEqual(["app.", "secret.", "custom."])
  })
})
