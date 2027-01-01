// SPDX-License-Identifier: AGPL-3.0-only
/**
 * audit.test.ts — audit queries against Postgres
 *
 * Requires PLOYDOK_TEST_PG_URL — skipped if absent.
 */
import { beforeAll, afterAll, describe, expect, it } from "bun:test"
import postgres from "postgres"
import { drizzle } from "drizzle-orm/postgres-js"
import { migrate } from "drizzle-orm/postgres-js/migrator"
import { join } from "node:path"
import { nanoid } from "nanoid"
import { createDb } from "../client"
import { apps, audit_log, projects, users } from "../schema"
import {
  countAuditEventsForOrg,
  listAuditEventsForOrg,
  listAuditEventsForUser,
  listAuditFacetsForOrg,
  resolveAuditEntities,
} from "./audit"

const PG_URL = Bun.env["PLOYDOK_TEST_PG_URL"]
const MIGRATIONS_DIR = join(import.meta.dir, "../../migrations")

const skip = !PG_URL
if (skip) {
  console.log(
    "[audit.test] PLOYDOK_TEST_PG_URL not set — skipping Postgres tests"
  )
}

describe.skipIf(skip)("audit queries", () => {
  const db = createDb(PG_URL!)
  let sql: ReturnType<typeof postgres>

  let userId1: string
  let userId2: string
  let orgId1: string
  let appId1: string
  let baseTime: Date

  beforeAll(async () => {
    sql = postgres(PG_URL!, { max: 1 })
    const migDb = drizzle(sql)
    await migrate(migDb, { migrationsFolder: MIGRATIONS_DIR })

    baseTime = new Date()
    userId1 = `audit-user-${nanoid(6)}`
    userId2 = `audit-user-${nanoid(6)}`
    orgId1 = `audit-org-${nanoid(6)}`
    appId1 = `audit-app-${nanoid(6)}`

    // Create test users
    await db.insert(users).values([
      {
        id: userId1,
        email: `${userId1}@test.local`,
        display_name: "Alice Ops",
        created_at: baseTime,
        updated_at: baseTime,
      },
      {
        id: userId2,
        email: `${userId2}@test.local`,
        display_name: "Bob Dev",
        created_at: baseTime,
        updated_at: baseTime,
      },
    ])

    // Create org (project) & app for entity resolution tests
    await db.insert(projects).values({
      id: orgId1,
      owner_id: userId1,
      name: "Acme Org",
      slug: `acme-${nanoid(6)}`,
      created_at: baseTime,
    })

    await db.insert(apps).values({
      id: appId1,
      project_id: orgId1,
      name: "Web Frontend",
      slug: "web-frontend",
      created_at: baseTime,
      updated_at: baseTime,
    })

    // Create test audit events
    await db.insert(audit_log).values([
      {
        user_id: userId1,
        action: "app.created",
        target_type: "app",
        target_id: appId1,
        metadata: JSON.stringify({ ok: true, note: "initial-deploy" }),
        org_id: orgId1,
        created_at: new Date(baseTime.getTime() - 4000),
      },
      {
        user_id: userId1,
        action: "app.updated",
        target_type: "app",
        target_id: appId1,
        metadata: JSON.stringify({ ok: false, error: "build_failed" }),
        org_id: orgId1,
        created_at: new Date(baseTime.getTime() - 3000),
      },
      {
        user_id: userId2,
        action: "auth.login.rejected",
        target_type: "organization",
        target_id: orgId1,
        metadata: JSON.stringify({ reason: "bad_password" }),
        org_id: orgId1,
        created_at: new Date(baseTime.getTime() - 2000),
      },
      {
        user_id: null,
        action: "system.gc",
        target_type: "app",
        target_id: "deleted-app-id",
        metadata: "{}",
        org_id: orgId1,
        created_at: new Date(baseTime.getTime() - 1000),
      },
    ])
  })

  afterAll(async () => {
    await sql.end()
  })

  it("lists audit events for org with pagination", async () => {
    const { events, nextCursor } = await listAuditEventsForOrg(db, orgId1, {
      limit: 2,
    })
    expect(events).toHaveLength(2)
    expect(nextCursor).not.toBeNull()
  })

  it("filters by actionPrefix", async () => {
    const { events } = await listAuditEventsForOrg(db, orgId1, {
      actionPrefix: "app.created",
    })
    expect(events).toHaveLength(1)
    expect(events[0]?.action).toBe("app.created")
  })

  it("filters by targetType", async () => {
    const { events } = await listAuditEventsForOrg(db, orgId1, {
      targetType: "organization",
    })
    expect(events).toHaveLength(1)
    expect(events.every((e) => e.target_type === "organization")).toBe(true)
  })

  it("filters by userId including system (null user_id)", async () => {
    const { events: userEvents } = await listAuditEventsForOrg(db, orgId1, {
      userId: userId1,
    })
    expect(userEvents).toHaveLength(2)
    expect(userEvents.every((e) => e.user_id === userId1)).toBe(true)

    const { events: systemEvents } = await listAuditEventsForOrg(db, orgId1, {
      userId: "system",
    })
    expect(systemEvents).toHaveLength(1)
    expect(systemEvents[0]?.user_id).toBeNull()
    expect(systemEvents[0]?.action).toBe("system.gc")
  })

  it("filters by from/to date window", async () => {
    const { events } = await listAuditEventsForOrg(db, orgId1, {
      from: new Date(baseTime.getTime() - 3500),
      to: new Date(baseTime.getTime() - 1500),
    })
    expect(events).toHaveLength(2)
  })

  it("filters by search query q across metadata and user display_name", async () => {
    const { events: byMeta } = await listAuditEventsForOrg(db, orgId1, {
      q: "initial-deploy",
    })
    expect(byMeta).toHaveLength(1)
    expect(byMeta[0]?.action).toBe("app.created")

    const { events: byActor } = await listAuditEventsForOrg(db, orgId1, {
      q: "Bob Dev",
    })
    expect(byActor).toHaveLength(1)
    expect(byActor[0]?.user_id).toBe(userId2)
  })

  it("filters by outcome (denied, failed, success)", async () => {
    const { events: denied } = await listAuditEventsForOrg(db, orgId1, {
      outcome: "denied",
    })
    expect(denied).toHaveLength(1)
    expect(denied[0]?.action).toBe("auth.login.rejected")

    const { events: failed } = await listAuditEventsForOrg(db, orgId1, {
      outcome: "failed",
    })
    expect(failed).toHaveLength(1)
    expect(failed[0]?.action).toBe("app.updated")

    const { events: success } = await listAuditEventsForOrg(db, orgId1, {
      outcome: "success",
    })
    expect(success).toHaveLength(2)
  })

  it("counts audit events with the same filters", async () => {
    const total = await countAuditEventsForOrg(db, orgId1)
    expect(total).toBe(4)

    const appCount = await countAuditEventsForOrg(db, orgId1, {
      actionPrefix: "app.",
    })
    expect(appCount).toBe(2)
  })

  it("lists distinct facets for org", async () => {
    const facets = await listAuditFacetsForOrg(db, orgId1)
    expect(facets.actors.map((a) => a.id).sort()).toEqual(
      [userId1, userId2].sort()
    )
    expect(facets.targetTypes).toEqual(["app", "organization"])
    expect(facets.actionPrefixes).toEqual(["app.", "auth.", "system."])
  })

  it("resolves actors and target entities in batch", async () => {
    const { events } = await listAuditEventsForOrg(db, orgId1, { limit: 10 })
    const entities = await resolveAuditEntities(db, orgId1, events)

    expect(entities.users.get(userId1)?.name).toBe("Alice Ops")
    expect(entities.apps.get(appId1)?.name).toBe("Web Frontend")
    expect(entities.apps.get("deleted-app-id")).toBeUndefined()
    expect(entities.projects.get(orgId1)?.name).toBe("Acme Org")
  })

  it("lists audit events for user", async () => {
    const { events } = await listAuditEventsForUser(db, userId1)
    expect(events.every((e) => e.user_id === userId1)).toBe(true)
  })
})
