// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, mock } from "bun:test"
import type { Db } from "@ploydok/db"
import type {
  AuditFacetsResult,
  AuditLogRow,
  AuditResolvedEntities,
} from "@ploydok/db/queries"
import {
  AuditEventResponseSchema,
  AuditListResponseSchema,
} from "@ploydok/shared"
import {
  createAuditRouter,
  escapeCsvField,
  EXPORT_ROW_CAP,
  type AuditRouterDeps,
} from "../../src/routes/audit"
import { asUser } from "../helpers/as-user"

const ORG_ID = "org-1"
const OWNER_ID = "user-owner"
const MEMBER_ID = "user-member"

function makeRow(overrides: Partial<AuditLogRow> = {}): AuditLogRow {
  return {
    id: 1,
    user_id: OWNER_ID,
    action: "app.created",
    target_type: "app",
    target_id: "app-1",
    metadata: JSON.stringify({ branch: "main", ok: true }),
    created_at: new Date("2027-01-01T12:00:00.000Z"),
    prev_hash: "prev-1",
    hash: "hash-1",
    signature: "sig-abc",
    key_id: "key-1",
    org_id: ORG_ID,
    ...overrides,
  }
}

function makeEntities(
  overrides: Partial<AuditResolvedEntities> = {}
): AuditResolvedEntities {
  return {
    users: new Map([
      [
        OWNER_ID,
        { id: OWNER_ID, name: "Alice Owner", email: "alice@ploydok.test" },
      ],
    ]),
    apps: new Map([
      ["app-1", { id: "app-1", name: "Web App", slug: "web-app" }],
    ]),
    services: new Map([
      ["svc-1", { id: "svc-1", name: "Redis Cache", slug: "redis-cache" }],
    ]),
    databases: new Map([["db-1", { id: "db-1", name: "Primary PG" }]]),
    projects: new Map([
      [ORG_ID, { id: ORG_ID, name: "Acme Corp", slug: "acme-corp" }],
    ]),
    installations: new Map([
      ["inst-1", { id: "inst-1", account_login: "acme-gh" }],
    ]),
    githubApps: new Map([
      ["singleton", { id: "singleton", name: "Ploydok", slug: "ploydok" }],
    ]),
    apiTokens: new Map([["tok-1", { id: "tok-1", name: "CI deploy" }]]),
    oauthClients: new Map([
      ["singleton", { id: "singleton", client_id: "cf-client" }],
    ]),
    ...overrides,
  }
}

function makeFacets(): AuditFacetsResult {
  return {
    actors: [
      { id: OWNER_ID, name: "Alice Owner", email: "alice@ploydok.test" },
    ],
    targetTypes: ["app", "organization"],
    actionPrefixes: ["app", "auth"],
  }
}

function createTestApp(
  depsOverrides: Partial<AuditRouterDeps> = {},
  userId = OWNER_ID
) {
  const getMembership = mock(async (_db: Db, orgId: string, uid: string) => {
    if (orgId === ORG_ID && uid === OWNER_ID) {
      return {
        id: "mem-1",
        project_id: ORG_ID,
        user_id: OWNER_ID,
        role: "owner" as const,
        accepted_at: new Date("2026-01-01T00:00:00.000Z"),
        created_at: new Date("2026-01-01T00:00:00.000Z"),
      }
    }
    if (orgId === ORG_ID && uid === MEMBER_ID) {
      return {
        id: "mem-2",
        project_id: ORG_ID,
        user_id: MEMBER_ID,
        role: "member" as const,
        accepted_at: new Date("2026-01-01T00:00:00.000Z"),
        created_at: new Date("2026-01-01T00:00:00.000Z"),
      }
    }
    return null
  })

  const listAuditEventsForOrg = mock(async () => ({
    events: [makeRow()],
    nextCursor: null as number | null,
  }))
  const countAuditEventsForOrg = mock(async () => 1)
  const getAuditEventForOrg = mock(
    async (_db: Db, orgId: string, eventId: number) =>
      orgId === ORG_ID && eventId === 1 ? makeRow({ id: 1 }) : null
  )
  const listAuditFacetsForOrg = mock(async () => makeFacets())
  const resolveAuditEntities = mock(async () => makeEntities())
  const insertAuditEntry = mock(async (_db: unknown, entry: unknown) =>
    makeRow({ id: 999, action: "audit.exported", metadata: JSON.stringify(entry) })
  )
  const getRetentionDays = mock(() => 45)

  const router = createAuditRouter({
    db: {} as Db,
    getMembership: getMembership as unknown as NonNullable<
      AuditRouterDeps["getMembership"]
    >,
    listAuditEventsForOrg: listAuditEventsForOrg as unknown as NonNullable<
      AuditRouterDeps["listAuditEventsForOrg"]
    >,
    countAuditEventsForOrg: countAuditEventsForOrg as unknown as NonNullable<
      AuditRouterDeps["countAuditEventsForOrg"]
    >,
    getAuditEventForOrg: getAuditEventForOrg as unknown as NonNullable<
      AuditRouterDeps["getAuditEventForOrg"]
    >,
    listAuditFacetsForOrg: listAuditFacetsForOrg as unknown as NonNullable<
      AuditRouterDeps["listAuditFacetsForOrg"]
    >,
    resolveAuditEntities: resolveAuditEntities as unknown as NonNullable<
      AuditRouterDeps["resolveAuditEntities"]
    >,
    insertAuditEntry: insertAuditEntry as unknown as NonNullable<
      AuditRouterDeps["insertAuditEntry"]
    >,
    getRetentionDays,
    ...depsOverrides,
  })

  return {
    app: asUser(router, userId),
    mocks: {
      getMembership,
      listAuditEventsForOrg,
      countAuditEventsForOrg,
      getAuditEventForOrg,
      listAuditFacetsForOrg,
      resolveAuditEntities,
      insertAuditEntry,
      getRetentionDays,
    },
  }
}

describe("GET /audit", () => {
  it("returns 400 when orgId is missing", async () => {
    const { app } = createTestApp()
    const res = await app.fetch(new Request("http://localhost/"))
    expect(res.status).toBe(400)
  })

  it("returns 403 for non-owner member", async () => {
    const { app } = createTestApp({}, MEMBER_ID)
    const res = await app.fetch(
      new Request(`http://localhost/?orgId=${ORG_ID}`)
    )
    expect(res.status).toBe(403)
  })

  it("returns 403 when user has no membership in the requested org", async () => {
    const { app } = createTestApp({}, "stranger-user")
    const res = await app.fetch(
      new Request(`http://localhost/?orgId=${ORG_ID}`)
    )
    expect(res.status).toBe(403)
  })

  it("returns 400 for invalid from/to dates or invalid outcome", async () => {
    const { app } = createTestApp()

    const badFrom = await app.fetch(
      new Request(`http://localhost/?orgId=${ORG_ID}&from=not-a-date`)
    )
    expect(badFrom.status).toBe(400)

    const badTo = await app.fetch(
      new Request(`http://localhost/?orgId=${ORG_ID}&to=invalid`)
    )
    expect(badTo.status).toBe(400)

    const badOutcome = await app.fetch(
      new Request(`http://localhost/?orgId=${ORG_ID}&outcome=unknown`)
    )
    expect(badOutcome.status).toBe(400)
  })

  it("returns enriched events, total, retentionDays, and facets", async () => {
    const rows: AuditLogRow[] = [
      makeRow({
        id: 10,
        action: "app.created",
        target_type: "app",
        target_id: "app-1",
        metadata: JSON.stringify({ branch: "main" }),
        signature: "sig-1",
      }),
      makeRow({
        id: 9,
        user_id: null,
        action: "auth.login.rejected",
        target_type: "organization",
        target_id: ORG_ID,
        metadata: JSON.stringify({ reason: "invalid_totp" }),
        signature: null,
      }),
      makeRow({
        id: 8,
        action: "app.deploy",
        target_type: "app",
        target_id: "deleted-app",
        metadata: JSON.stringify({ ok: false, step: "build" }),
        signature: null,
      }),
      makeRow({
        id: 7,
        action: "github.synced",
        target_type: "github_installation",
        target_id: "inst-1",
        metadata: "not-valid-json",
        signature: "sig-2",
      }),
    ]

    const { app } = createTestApp({
      listAuditEventsForOrg: mock(async () => ({
        events: rows,
        nextCursor: 7,
      })) as unknown as NonNullable<AuditRouterDeps["listAuditEventsForOrg"]>,
      countAuditEventsForOrg: mock(async () => 42),
    })

    const res = await app.fetch(
      new Request(`http://localhost/?orgId=${ORG_ID}`)
    )
    expect(res.status).toBe(200)

    const raw = await res.json()
    const parsed = AuditListResponseSchema.parse(raw)

    expect(parsed.total).toBe(42)
    expect(parsed.retentionDays).toBe(45)
    expect(parsed.nextCursor).toBe(7)
    expect(parsed.facets).toEqual(makeFacets())

    // Row 10: signed success with resolved actor and app target
    expect(parsed.events[0]?.actor).toEqual({
      id: OWNER_ID,
      name: "Alice Owner",
      email: "alice@ploydok.test",
    })
    expect(parsed.events[0]?.target).toEqual({
      type: "app",
      id: "app-1",
      name: "Web App",
      slug: "web-app",
      exists: true,
    })
    expect(parsed.events[0]?.outcome).toBe("success")
    expect(parsed.events[0]?.parsed_metadata).toEqual({ branch: "main" })
    expect(parsed.events[0]?.signed).toBe(true)

    // Row 9: denied, system actor (null), resolved organization
    expect(parsed.events[1]?.actor).toBeNull()
    expect(parsed.events[1]?.outcome).toBe("denied")
    expect(parsed.events[1]?.target).toEqual({
      type: "organization",
      id: ORG_ID,
      name: "Acme Corp",
      slug: "acme-corp",
      exists: true,
    })
    expect(parsed.events[1]?.signed).toBe(false)

    // Row 8: failed (ok: false), deleted target (exists: false)
    expect(parsed.events[2]?.outcome).toBe("failed")
    expect(parsed.events[2]?.target).toEqual({
      type: "app",
      id: "deleted-app",
      name: null,
      slug: null,
      exists: false,
    })

    // Row 7: malformed metadata falls back to {}, github_installation resolved
    expect(parsed.events[3]?.parsed_metadata).toEqual({})
    expect(parsed.events[3]?.target).toEqual({
      type: "github_installation",
      id: "inst-1",
      name: "acme-gh",
      slug: null,
      exists: true,
    })
    expect(parsed.events[3]?.signed).toBe(true)
  })

  it("resolves github_app, api_token, user, and cloudflare_oauth_client targets", async () => {
    const rows: AuditLogRow[] = [
      makeRow({
        id: 4,
        action: "github.webhook.activated",
        target_type: "github_app",
        target_id: "singleton",
      }),
      makeRow({
        id: 3,
        action: "api_token.used",
        target_type: "api_token",
        target_id: "tok-1",
      }),
      makeRow({
        id: 2,
        action: "2fa.verified",
        target_type: "user",
        target_id: OWNER_ID,
      }),
      makeRow({
        id: 1,
        action: "cloudflare.oauth_client_saved",
        target_type: "cloudflare_oauth_client",
        target_id: "singleton",
      }),
    ]

    const { app } = createTestApp({
      listAuditEventsForOrg: mock(async () => ({
        events: rows,
        nextCursor: null,
      })) as unknown as NonNullable<AuditRouterDeps["listAuditEventsForOrg"]>,
    })

    const res = await app.fetch(
      new Request(`http://localhost/?orgId=${ORG_ID}`)
    )
    expect(res.status).toBe(200)
    const parsed = AuditListResponseSchema.parse(await res.json())
    expect(parsed.events.map((event) => event.target)).toEqual([
      {
        type: "github_app",
        id: "singleton",
        name: "Ploydok",
        slug: "ploydok",
        exists: true,
      },
      {
        type: "api_token",
        id: "tok-1",
        name: "CI deploy",
        slug: null,
        exists: true,
      },
      {
        type: "user",
        id: OWNER_ID,
        name: "Alice Owner",
        slug: null,
        exists: true,
      },
      {
        type: "cloudflare_oauth_client",
        id: "singleton",
        name: "cf-client",
        slug: null,
        exists: true,
      },
    ])
  })

  it("forwards all filter query params to list and count queries", async () => {
    const { app, mocks } = createTestApp()
    const fromIso = "2027-01-01T00:00:00.000Z"
    const toIso = "2027-01-02T00:00:00.000Z"

    const res = await app.fetch(
      new Request(
        `http://localhost/?orgId=${ORG_ID}&limit=25&cursor=100&actionPrefix=app.&targetType=app&userId=system&from=${encodeURIComponent(
          fromIso
        )}&to=${encodeURIComponent(toIso)}&q=deploy&outcome=failed`
      )
    )
    expect(res.status).toBe(200)

    expect(mocks.listAuditEventsForOrg).toHaveBeenCalledTimes(1)
    const listArgs = mocks.listAuditEventsForOrg.mock.calls[0] as unknown[]
    expect(listArgs[1]).toBe(ORG_ID)
    expect(listArgs[2]).toEqual({
      limit: 25,
      cursor: 100,
      actionPrefix: "app.",
      targetType: "app",
      userId: "system",
      from: new Date(fromIso),
      to: new Date(toIso),
      q: "deploy",
      outcome: "failed",
    })

    expect(mocks.countAuditEventsForOrg).toHaveBeenCalledTimes(1)
    const countArgs = mocks.countAuditEventsForOrg.mock.calls[0] as unknown[]
    expect(countArgs[2]).toEqual({
      actionPrefix: "app.",
      targetType: "app",
      userId: "system",
      from: new Date(fromIso),
      to: new Date(toIso),
      q: "deploy",
      outcome: "failed",
    })

    // Facets skipped when cursor is supplied
    expect(mocks.listAuditFacetsForOrg).toHaveBeenCalledTimes(0)
  })
})

describe("GET /audit/export", () => {
  it("returns 403 for non-owner", async () => {
    const { app } = createTestApp({}, MEMBER_ID)
    const res = await app.fetch(
      new Request(`http://localhost/export?orgId=${ORG_ID}&format=csv`)
    )
    expect(res.status).toBe(403)
  })

  it("returns 400 for unsupported format", async () => {
    const { app } = createTestApp()
    const res = await app.fetch(
      new Request(`http://localhost/export?orgId=${ORG_ID}&format=xml`)
    )
    expect(res.status).toBe(400)
  })

  it("exports CSV with proper headers, RFC 4180 escaping, formula guard, and records audit.exported", async () => {
    const dangerousRow = makeRow({
      id: 55,
      action: "app.updated",
      target_type: "app",
      target_id: "app-1",
      metadata: JSON.stringify({ note: 'hello, "world"' }),
    })

    const entities = makeEntities({
      apps: new Map([
        ["app-1", { id: "app-1", name: "=SUM(A1:A2)", slug: "sum-app" }],
      ]),
    })

    const { app, mocks } = createTestApp({
      listAuditEventsForOrg: mock(async () => ({
        events: [dangerousRow],
        nextCursor: 54, // indicates truncation
      })) as unknown as NonNullable<AuditRouterDeps["listAuditEventsForOrg"]>,
      resolveAuditEntities: mock(async () => entities),
    })

    const res = await app.fetch(
      new Request(
        `http://localhost/export?orgId=${ORG_ID}&format=csv&outcome=success`
      )
    )
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toContain("text/csv")
    expect(res.headers.get("content-disposition")).toMatch(
      /^attachment; filename="audit-log-\d{4}-\d{2}-\d{2}\.csv"$/
    )
    expect(res.headers.get("x-audit-row-cap")).toBe(String(EXPORT_ROW_CAP))
    expect(res.headers.get("x-audit-truncated")).toBe("true")

    const body = await res.text()
    const lines = body.split("\r\n")
    expect(lines[0]).toBe(
      "id,created_at,action,outcome,actor_email,actor_name,actor_id,target_type,target_name,target_id,signed,metadata"
    )
    // Target name with leading '=' must be guarded with leading single quote
    expect(lines[1]).toContain("'=SUM(A1:A2)")
    // Metadata with commas and quotes must be RFC 4180 quoted
    expect(lines[1]).toContain('"{""note"":""hello, \\""world\\""""}"')

    // audit.exported recorded
    expect(mocks.insertAuditEntry).toHaveBeenCalledTimes(1)
    const auditCall = mocks.insertAuditEntry.mock.calls[0] as unknown[]
    expect(auditCall[1]).toMatchObject({
      user_id: OWNER_ID,
      action: "audit.exported",
      target_type: "organization",
      target_id: ORG_ID,
      org_id: ORG_ID,
      metadata: {
        format: "csv",
        row_count: 1,
        truncated: true,
        filters: { outcome: "success" },
      },
    })
  })

  it("exports JSON with envelope metadata and records audit.exported", async () => {
    const { app, mocks } = createTestApp({
      listAuditEventsForOrg: mock(async () => ({
        events: [makeRow({ id: 77 })],
        nextCursor: null,
      })) as unknown as NonNullable<AuditRouterDeps["listAuditEventsForOrg"]>,
    })

    const res = await app.fetch(
      new Request(
        `http://localhost/export?orgId=${ORG_ID}&format=json&actionPrefix=app.`
      )
    )
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toContain("application/json")
    expect(res.headers.get("content-disposition")).toMatch(
      /^attachment; filename="audit-log-\d{4}-\d{2}-\d{2}\.json"$/
    )
    expect(res.headers.get("x-audit-row-cap")).toBe(String(EXPORT_ROW_CAP))
    expect(res.headers.get("x-audit-truncated")).toBe("false")

    const payload = (await res.json()) as {
      exportedAt: string
      orgId: string
      rowCap: number
      truncated: boolean
      filters: Record<string, string>
      count: number
      events: Array<{ id: number; outcome: string }>
    }
    expect(payload.orgId).toBe(ORG_ID)
    expect(payload.rowCap).toBe(EXPORT_ROW_CAP)
    expect(payload.truncated).toBe(false)
    expect(payload.filters).toEqual({ actionPrefix: "app." })
    expect(payload.count).toBe(1)
    expect(payload.events[0]?.id).toBe(77)
    expect(payload.events[0]?.outcome).toBe("success")

    expect(mocks.insertAuditEntry).toHaveBeenCalledTimes(1)
  })

  it("guards CSV formula prefixes (=, +, -, @, tab, CR)", () => {
    expect(escapeCsvField("=cmd|' /C calc'!A0")).toBe("'=cmd|' /C calc'!A0")
    expect(escapeCsvField("+1+1")).toBe("'+1+1")
    expect(escapeCsvField("-2+3")).toBe("'-2+3")
    expect(escapeCsvField("@SUM(1+1)")).toBe("'@SUM(1+1)")
    expect(escapeCsvField("\t=1+1")).toBe("'\t=1+1")
    expect(escapeCsvField("\r=1+1")).toBe("\"'\\r=1+1\"".replace("\\r", "\r"))
    expect(escapeCsvField("plain")).toBe("plain")
    expect(escapeCsvField('a, "b"\nc')).toBe('"a, ""b""\nc"')
  })
})

describe("GET /audit/:eventId", () => {
  it("returns 400 for invalid eventId", async () => {
    const { app } = createTestApp()
    for (const bad of ["abc", "0", "-5", "12.3"]) {
      const res = await app.fetch(
        new Request(`http://localhost/${bad}?orgId=${ORG_ID}`)
      )
      expect(res.status).toBe(400)
    }
  })

  it("returns 400 when orgId is missing", async () => {
    const { app } = createTestApp()
    const res = await app.fetch(new Request("http://localhost/1"))
    expect(res.status).toBe(400)
  })

  it("returns 403 for non-owner member", async () => {
    const { app } = createTestApp({}, MEMBER_ID)
    const res = await app.fetch(
      new Request(`http://localhost/1?orgId=${ORG_ID}`)
    )
    expect(res.status).toBe(403)
  })

  it("returns 404 when event does not exist in org", async () => {
    const { app, mocks } = createTestApp()
    const res = await app.fetch(
      new Request(`http://localhost/999?orgId=${ORG_ID}`)
    )
    expect(res.status).toBe(404)
    expect(mocks.getAuditEventForOrg).toHaveBeenCalledTimes(1)
  })

  it("returns 200 with enriched event when found", async () => {
    const getAuditEventForOrg = mock(async () =>
      makeRow({
        id: 42,
        action: "secret.updated",
        target_type: "app",
        target_id: "app-1",
        metadata: JSON.stringify({ key: "API_KEY", ok: true }),
        signature: "sig-42",
      })
    )
    const { app } = createTestApp({
      getAuditEventForOrg: getAuditEventForOrg as unknown as NonNullable<
        AuditRouterDeps["getAuditEventForOrg"]
      >,
    })

    const res = await app.fetch(
      new Request(`http://localhost/42?orgId=${ORG_ID}`)
    )
    expect(res.status).toBe(200)
    const parsed = AuditEventResponseSchema.parse(await res.json())
    expect(parsed.event.id).toBe(42)
    expect(parsed.event.action).toBe("secret.updated")
    expect(parsed.event.actor).toEqual({
      id: OWNER_ID,
      name: "Alice Owner",
      email: "alice@ploydok.test",
    })
    expect(parsed.event.target).toEqual({
      type: "app",
      id: "app-1",
      name: "Web App",
      slug: "web-app",
      exists: true,
    })
    expect(parsed.event.signed).toBe(true)
    expect(getAuditEventForOrg).toHaveBeenCalledTimes(1)
  })
})
