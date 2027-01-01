// SPDX-License-Identifier: AGPL-3.0-only
import { Hono } from "hono"
import { HTTPException } from "hono/http-exception"
import type { Context } from "hono"
import { createDb, type Db } from "@ploydok/db"
import {
  countAuditEventsForOrg,
  getAuditEventForOrg,
  getMembership,
  insertAuditEntry,
  listAuditEventsForOrg,
  listAuditFacetsForOrg,
  resolveAuditEntities,
  type AuditLogRow,
  type AuditOrgFilterOptions,
  type AuditResolvedEntities,
} from "@ploydok/db/queries"
import {
  AuditOutcomeSchema,
  type AuditEvent,
  type AuditOutcome,
  type AuditTarget,
} from "@ploydok/shared"
import { env } from "../env"
import type { AuthUser } from "../auth/middleware"
import { requireScope } from "../auth/require-scope"
import { childLogger } from "../logger"
import { getAuditRetentionDays } from "../worker/handlers/audit-retention"

const log = childLogger("audit")
const defaultDb = createDb(env.DATABASE_URL)

export const EXPORT_ROW_CAP = 5000

const CSV_COLUMNS = [
  "id",
  "created_at",
  "action",
  "outcome",
  "actor_email",
  "actor_name",
  "actor_id",
  "target_type",
  "target_name",
  "target_id",
  "signed",
  "metadata",
] as const

export function parseAuditMetadata(raw: string): Record<string, unknown> {
  if (!raw) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return {}
  } catch {
    return {}
  }
}

export function deriveAuditOutcome(
  action: string,
  parsedMetadata: Record<string, unknown>
): AuditOutcome {
  if (action.endsWith(".rejected") || action.endsWith(".locked")) {
    return "denied"
  }
  if (parsedMetadata["ok"] === false) {
    return "failed"
  }
  return "success"
}

function resolveTarget(
  row: AuditLogRow,
  entities: AuditResolvedEntities
): AuditTarget {
  const { target_type: type, target_id: id } = row

  switch (type) {
    case "app":
    case "secret": {
      const app = entities.apps.get(id)
      return {
        type,
        id,
        name: app?.name ?? null,
        slug: app?.slug ?? null,
        exists: Boolean(app),
      }
    }
    case "service": {
      const svc = entities.services.get(id)
      return {
        type,
        id,
        name: svc?.name ?? null,
        slug: svc?.slug ?? null,
        exists: Boolean(svc),
      }
    }
    case "database": {
      const database = entities.databases.get(id)
      return {
        type,
        id,
        name: database?.name ?? null,
        slug: null,
        exists: Boolean(database),
      }
    }
    case "organization":
    case "cloudflare_connection": {
      const project = entities.projects.get(id)
      return {
        type,
        id,
        name: project?.name ?? null,
        slug: project?.slug ?? null,
        exists: Boolean(project),
      }
    }
    case "github_installation": {
      const installation = entities.installations.get(id)
      return {
        type,
        id,
        name: installation?.account_login ?? null,
        slug: null,
        exists: Boolean(installation),
      }
    }
    case "github_app": {
      const app = entities.githubApps.get(id)
      return {
        type,
        id,
        name: app?.name ?? null,
        slug: app?.slug ?? null,
        exists: Boolean(app),
      }
    }
    case "api_token": {
      const token = entities.apiTokens.get(id)
      return {
        type,
        id,
        name: token?.name ?? null,
        slug: null,
        exists: Boolean(token),
      }
    }
    case "user": {
      const user = entities.users.get(id)
      return {
        type,
        id,
        name: user?.name ?? user?.email ?? null,
        slug: null,
        exists: Boolean(user),
      }
    }
    case "cloudflare_oauth_client": {
      const client = entities.oauthClients.get(id)
      return {
        type,
        id,
        name: client?.client_id ?? (id === "instance" ? "instance" : null),
        slug: null,
        exists: Boolean(client) || id === "instance",
      }
    }
    default:
      return {
        type,
        id,
        name: null,
        slug: null,
        exists: false,
      }
  }
}

export async function enrichAuditEvents(
  db: Db,
  orgId: string,
  rows: AuditLogRow[],
  resolveEntitiesFn: typeof resolveAuditEntities = resolveAuditEntities
): Promise<AuditEvent[]> {
  if (rows.length === 0) return []
  const entities = await resolveEntitiesFn(db, orgId, rows)

  return rows.map((row) => {
    const parsed_metadata = parseAuditMetadata(row.metadata)
    const outcome = deriveAuditOutcome(row.action, parsed_metadata)
    const actor = row.user_id ? (entities.users.get(row.user_id) ?? null) : null
    const target = resolveTarget(row, entities)

    return {
      id: row.id,
      user_id: row.user_id,
      action: row.action,
      target_type: row.target_type,
      target_id: row.target_id,
      metadata: row.metadata,
      created_at: row.created_at,
      prev_hash: row.prev_hash,
      hash: row.hash,
      org_id: row.org_id,
      actor,
      target,
      outcome,
      parsed_metadata,
      signed: Boolean(row.signature),
    }
  })
}

export function escapeCsvField(
  value: string | number | boolean | null | undefined
): string {
  if (value === null || value === undefined) return ""
  let str = String(value)
  // Guard against spreadsheet formula injection (CSV/DDE injection).
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`
  }
  return str
}

export function formatAuditCsv(events: AuditEvent[]): string {
  const header = CSV_COLUMNS.join(",")
  const lines = events.map((event) => {
    const createdAt =
      event.created_at instanceof Date
        ? event.created_at.toISOString()
        : String(event.created_at)

    const values = [
      event.id,
      createdAt,
      event.action,
      event.outcome,
      event.actor?.email ?? "",
      event.actor?.name ?? "",
      event.user_id ?? "",
      event.target_type,
      event.target?.name ?? "",
      event.target_id,
      event.signed,
      event.metadata,
    ]
    return values.map(escapeCsvField).join(",")
  })
  return [header, ...lines].join("\r\n")
}

function parseFilterParams(c: Context): {
  orgId: string
  filters: AuditOrgFilterOptions
  serializedFilters: Record<string, string>
} {
  const orgId = c.req.query("orgId")
  if (!orgId) {
    throw new HTTPException(400, { message: "orgId query parameter required" })
  }

  const actionPrefix = c.req.query("actionPrefix")?.trim() || undefined
  const targetType = c.req.query("targetType")?.trim() || undefined
  const userId = c.req.query("userId")?.trim() || undefined
  const q = c.req.query("q")?.trim() || undefined
  const fromStr = c.req.query("from")?.trim() || undefined
  const toStr = c.req.query("to")?.trim() || undefined
  const outcomeStr = c.req.query("outcome")?.trim() || undefined

  let from: Date | undefined
  if (fromStr) {
    const parsed = new Date(fromStr)
    if (Number.isNaN(parsed.getTime())) {
      throw new HTTPException(400, {
        message: "Invalid 'from' query parameter: expected ISO date string",
      })
    }
    from = parsed
  }

  let to: Date | undefined
  if (toStr) {
    const parsed = new Date(toStr)
    if (Number.isNaN(parsed.getTime())) {
      throw new HTTPException(400, {
        message: "Invalid 'to' query parameter: expected ISO date string",
      })
    }
    to = parsed
  }

  let outcome: AuditOutcome | undefined
  if (outcomeStr) {
    const parsed = AuditOutcomeSchema.safeParse(outcomeStr)
    if (!parsed.success) {
      throw new HTTPException(400, {
        message:
          "Invalid 'outcome' query parameter: expected success, failed, or denied",
      })
    }
    outcome = parsed.data
  }

  const filters: AuditOrgFilterOptions = {
    ...(actionPrefix && { actionPrefix }),
    ...(targetType && { targetType }),
    ...(userId && { userId }),
    ...(from && { from }),
    ...(to && { to }),
    ...(q && { q }),
    ...(outcome && { outcome }),
  }

  const serializedFilters: Record<string, string> = {}
  if (actionPrefix) serializedFilters["actionPrefix"] = actionPrefix
  if (targetType) serializedFilters["targetType"] = targetType
  if (userId) serializedFilters["userId"] = userId
  if (from) serializedFilters["from"] = from.toISOString()
  if (to) serializedFilters["to"] = to.toISOString()
  if (q) serializedFilters["q"] = q
  if (outcome) serializedFilters["outcome"] = outcome

  return { orgId, filters, serializedFilters }
}

export interface AuditRouterDeps {
  db?: Db
  getMembership?: typeof getMembership
  listAuditEventsForOrg?: typeof listAuditEventsForOrg
  countAuditEventsForOrg?: typeof countAuditEventsForOrg
  getAuditEventForOrg?: typeof getAuditEventForOrg
  listAuditFacetsForOrg?: typeof listAuditFacetsForOrg
  resolveAuditEntities?: typeof resolveAuditEntities
  insertAuditEntry?: typeof insertAuditEntry
  getRetentionDays?: typeof getAuditRetentionDays
}

export function createAuditRouter(deps: AuditRouterDeps = {}): Hono {
  const db = deps.db ?? defaultDb
  const getMembershipFn = deps.getMembership ?? getMembership
  const listEventsFn = deps.listAuditEventsForOrg ?? listAuditEventsForOrg
  const countEventsFn = deps.countAuditEventsForOrg ?? countAuditEventsForOrg
  const getEventFn = deps.getAuditEventForOrg ?? getAuditEventForOrg
  const listFacetsFn = deps.listAuditFacetsForOrg ?? listAuditFacetsForOrg
  const resolveEntitiesFn = deps.resolveAuditEntities ?? resolveAuditEntities
  const insertAuditFn = deps.insertAuditEntry ?? insertAuditEntry
  const getRetentionDaysFn = deps.getRetentionDays ?? getAuditRetentionDays

  const router = new Hono()

  async function requireOrgOwner(orgId: string, userId: string): Promise<void> {
    // Verify ownership: user must be an accepted owner of THIS org (audit_log is
    // keyed by project.id, which is what the client sends as orgId). Binding the
    // check to the requested orgId prevents cross-tenant audit reads.
    const membership = await getMembershipFn(db, orgId, userId)
    if (!membership || !membership.accepted_at || membership.role !== "owner") {
      throw new HTTPException(403, { message: "Access denied" })
    }
  }

  /**
   * GET /audit?orgId=&limit=&cursor=&actionPrefix=&targetType=&userId=&from=&to=&q=&outcome=
   *
   * Lists enriched audit events for an organization (requires ownership).
   * Uses cursor-based pagination for efficient scrolling.
   */
  router.get("/", requireScope("admin:*"), async (c: Context) => {
    const user = c.get("user") as AuthUser
    const { orgId, filters } = parseFilterParams(c)

    await requireOrgOwner(orgId, user.id)

    const limitStr = c.req.query("limit") ?? "50"
    const cursorStr = c.req.query("cursor")
    const includeFacetsParam = c.req.query("includeFacets")

    const limit = Math.min(Math.max(parseInt(limitStr, 10) || 50, 1), 200)
    let cursor: number | undefined
    if (cursorStr !== undefined && cursorStr !== "") {
      const parsedCursor = parseInt(cursorStr, 10)
      if (!Number.isFinite(parsedCursor)) {
        throw new HTTPException(400, {
          message: "Invalid 'cursor' query parameter",
        })
      }
      cursor = parsedCursor
    }

    const shouldIncludeFacets =
      includeFacetsParam === "true" ||
      (includeFacetsParam !== "false" && cursor === undefined)

    const [{ events: rawEvents, nextCursor }, total, facets] =
      await Promise.all([
        listEventsFn(db, orgId, {
          ...filters,
          limit,
          ...(cursor !== undefined && { cursor }),
        }),
        countEventsFn(db, orgId, filters),
        shouldIncludeFacets
          ? listFacetsFn(db, orgId)
          : Promise.resolve(undefined),
      ])

    const events = await enrichAuditEvents(
      db,
      orgId,
      rawEvents,
      resolveEntitiesFn
    )

    return c.json({
      events,
      nextCursor,
      total,
      retentionDays: getRetentionDaysFn(),
      ...(facets !== undefined && { facets }),
    })
  })

  /**
   * GET /audit/export?orgId=&format=csv|json&actionPrefix=&targetType=&userId=&from=&to=&q=&outcome=
   *
   * Exports up to 5000 matching audit events as CSV or JSON (requires ownership)
   * and records an `audit.exported` entry in the audit log.
   */
  router.get("/export", requireScope("admin:*"), async (c: Context) => {
    const user = c.get("user") as AuthUser
    const { orgId, filters, serializedFilters } = parseFilterParams(c)

    await requireOrgOwner(orgId, user.id)

    const format = (c.req.query("format") ?? "csv").toLowerCase()
    if (format !== "csv" && format !== "json") {
      throw new HTTPException(400, {
        message: "Invalid 'format' query parameter: expected csv or json",
      })
    }

    const { events: rawEvents, nextCursor } = await listEventsFn(db, orgId, {
      ...filters,
      limit: EXPORT_ROW_CAP,
    })
    const truncated = nextCursor !== null

    const events = await enrichAuditEvents(
      db,
      orgId,
      rawEvents,
      resolveEntitiesFn
    )

    try {
      await insertAuditFn(db, {
        user_id: user.id,
        action: "audit.exported",
        target_type: "organization",
        target_id: orgId,
        org_id: orgId,
        metadata: {
          format,
          row_count: events.length,
          truncated,
          filters: serializedFilters,
        },
        created_at: new Date(),
      })
    } catch (err) {
      log.warn(
        { err: err instanceof Error ? err.message : String(err), orgId },
        "audit.export_log_failed"
      )
    }

    const dateStr = new Date().toISOString().slice(0, 10)
    const headers: Record<string, string> = {
      "Content-Disposition": `attachment; filename="audit-log-${dateStr}.${format}"`,
      "X-Audit-Row-Cap": String(EXPORT_ROW_CAP),
      "X-Audit-Truncated": String(truncated),
    }

    if (format === "json") {
      const payload = JSON.stringify(
        {
          exportedAt: new Date().toISOString(),
          orgId,
          rowCap: EXPORT_ROW_CAP,
          truncated,
          filters: serializedFilters,
          count: events.length,
          events,
        },
        null,
        2
      )
      return new Response(payload, {
        status: 200,
        headers: {
          ...headers,
          "Content-Type": "application/json; charset=utf-8",
        },
      })
    }

    const csv = formatAuditCsv(events)
    return new Response(csv, {
      status: 200,
      headers: {
        ...headers,
        "Content-Type": "text/csv; charset=utf-8",
      },
    })
  })

  /**
   * GET /audit/:eventId?orgId=
   *
   * Fetches a single enriched audit event scoped to the organization (requires ownership).
   * Registered after GET /export so /export is never captured as :eventId.
   */
  router.get("/:eventId", requireScope("admin:*"), async (c: Context) => {
    const user = c.get("user") as AuthUser
    const rawEventId = c.req.param("eventId")
    if (!rawEventId || !/^\d+$/.test(rawEventId)) {
      throw new HTTPException(400, {
        message: "Invalid 'eventId' path parameter: expected positive integer",
      })
    }
    const eventId = Number.parseInt(rawEventId, 10)
    if (!Number.isSafeInteger(eventId) || eventId <= 0) {
      throw new HTTPException(400, {
        message: "Invalid 'eventId' path parameter: expected positive integer",
      })
    }

    const orgId = c.req.query("orgId")
    if (!orgId) {
      throw new HTTPException(400, {
        message: "orgId query parameter required",
      })
    }

    await requireOrgOwner(orgId, user.id)

    const row = await getEventFn(db, orgId, eventId)
    if (!row) {
      throw new HTTPException(404, { message: "Audit event not found" })
    }

    const [event] = await enrichAuditEvents(db, orgId, [row], resolveEntitiesFn)
    return c.json({ event })
  })

  return router
}

export const auditRouter = createAuditRouter()
