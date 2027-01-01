// SPDX-License-Identifier: AGPL-3.0-only
import {
  and,
  desc,
  eq,
  gte,
  ilike,
  inArray,
  isNotNull,
  isNull,
  like,
  lte,
  not,
  or,
  sql,
  type SQL,
} from "drizzle-orm"
import {
  api_tokens,
  apps,
  audit_log,
  cloudflare_oauth_client,
  databases,
  github_app,
  projects,
  provider_installations,
  services,
  users,
} from "../schema"
import type { Db } from "../client"

export type AuditLogRow = typeof audit_log.$inferSelect
export type AuditOutcomeFilter = "success" | "failed" | "denied"

export interface AuditOrgFilterOptions {
  actionPrefix?: string
  targetType?: string
  userId?: string
  from?: Date
  to?: Date
  q?: string
  outcome?: AuditOutcomeFilter
}

export interface ListAuditEventsForOrgOptions extends AuditOrgFilterOptions {
  limit?: number
  cursor?: number
}

export interface AuditFacetActor {
  id: string
  name: string | null
  email: string
}

export interface AuditFacetsResult {
  actors: AuditFacetActor[]
  targetTypes: string[]
  actionPrefixes: string[]
}

export interface AuditResolvedEntities {
  users: Map<string, { id: string; name: string | null; email: string }>
  apps: Map<string, { id: string; name: string; slug: string }>
  services: Map<string, { id: string; name: string; slug: string }>
  databases: Map<string, { id: string; name: string }>
  projects: Map<string, { id: string; name: string; slug: string }>
  installations: Map<string, { id: string; account_login: string }>
  githubApps: Map<string, { id: string; name: string; slug: string }>
  apiTokens: Map<string, { id: string; name: string }>
  oauthClients: Map<string, { id: string; client_id: string }>
}

// LIKE wildcards coming from a caller-supplied string must stay literal.
function escapeLikePattern(value: string): string {
  return value.replace(/([\\%_])/g, "\\$1")
}

function buildOrgAuditConditions(
  orgId: string,
  opts: AuditOrgFilterOptions
): SQL[] {
  const { actionPrefix, targetType, userId, from, to, q, outcome } = opts
  const conditions: SQL[] = [eq(audit_log.org_id, orgId)]

  if (actionPrefix) {
    conditions.push(
      ilike(audit_log.action, `${escapeLikePattern(actionPrefix)}%`)
    )
  }

  if (targetType) {
    conditions.push(eq(audit_log.target_type, targetType))
  }

  if (userId) {
    if (userId === "system") {
      conditions.push(isNull(audit_log.user_id))
    } else {
      conditions.push(eq(audit_log.user_id, userId))
    }
  }

  if (from) {
    conditions.push(gte(audit_log.created_at, from))
  }

  if (to) {
    conditions.push(lte(audit_log.created_at, to))
  }

  const trimmedQ = q?.trim()
  if (trimmedQ) {
    const pattern = `%${escapeLikePattern(trimmedQ)}%`
    conditions.push(
      or(
        ilike(audit_log.action, pattern),
        ilike(audit_log.target_type, pattern),
        ilike(audit_log.target_id, pattern),
        ilike(audit_log.metadata, pattern),
        sql`EXISTS (SELECT 1 FROM ${users} WHERE ${users.id} = ${audit_log.user_id} AND (${users.email} ILIKE ${pattern} OR ${users.display_name} ILIKE ${pattern}))`,
        sql`(${audit_log.target_type} IN ('app', 'secret') AND EXISTS (SELECT 1 FROM ${apps} WHERE ${apps.id} = ${audit_log.target_id} AND ${apps.project_id} = ${orgId} AND (${apps.name} ILIKE ${pattern} OR ${apps.slug} ILIKE ${pattern})))`,
        sql`(${audit_log.target_type} = 'service' AND EXISTS (SELECT 1 FROM ${services} WHERE ${services.id} = ${audit_log.target_id} AND ${services.project_id} = ${orgId} AND (${services.name} ILIKE ${pattern} OR ${services.slug} ILIKE ${pattern})))`,
        sql`(${audit_log.target_type} = 'database' AND EXISTS (SELECT 1 FROM ${databases} WHERE ${databases.id} = ${audit_log.target_id} AND ${databases.project_id} = ${orgId} AND ${databases.name} ILIKE ${pattern}))`
      )!
    )
  }

  if (outcome) {
    const deniedExpr = or(
      like(audit_log.action, "%.rejected"),
      like(audit_log.action, "%.locked")
    )!
    const failedMetadataExpr = like(audit_log.metadata, '%"ok":false%')

    if (outcome === "denied") {
      conditions.push(deniedExpr)
    } else if (outcome === "failed") {
      conditions.push(and(not(deniedExpr), failedMetadataExpr)!)
    } else if (outcome === "success") {
      conditions.push(and(not(deniedExpr), not(failedMetadataExpr))!)
    }
  }

  return conditions
}

/**
 * Lists audit events for a given organization, ordered by id descending.
 * Supports cursor-based pagination (cursor = id of last seen row).
 */
export async function listAuditEventsForOrg(
  db: Db,
  orgId: string,
  opts: ListAuditEventsForOrgOptions = {}
): Promise<{
  events: AuditLogRow[]
  nextCursor: number | null
}> {
  const { limit = 50, cursor } = opts

  const conditions = buildOrgAuditConditions(orgId, opts)

  if (cursor !== undefined) {
    conditions.push(sql`${audit_log.id} < ${cursor}`)
  }

  const rows = await db
    .select()
    .from(audit_log)
    .where(and(...conditions))
    .orderBy(desc(audit_log.id))
    .limit(limit + 1)

  const events = rows.slice(0, limit)
  const nextCursor =
    rows.length > limit ? (events[events.length - 1]?.id ?? null) : null

  return { events, nextCursor }
}

/**
 * Counts audit events matching the given org and filter options (ignoring cursor/limit).
 */
export async function countAuditEventsForOrg(
  db: Db,
  orgId: string,
  opts: AuditOrgFilterOptions = {}
): Promise<number> {
  const conditions = buildOrgAuditConditions(orgId, opts)
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(audit_log)
    .where(and(...conditions))

  return Number(row?.count ?? 0)
}

/**
 * Fetches a single audit event scoped to the given organization.
 */
export async function getAuditEventForOrg(
  db: Db,
  orgId: string,
  eventId: number
): Promise<AuditLogRow | null> {
  const [row] = await db
    .select()
    .from(audit_log)
    .where(and(eq(audit_log.org_id, orgId), eq(audit_log.id, eventId)))
    .limit(1)

  return row ?? null
}

/**
 * Lists distinct actors, target types, and action prefixes present in an org's audit log.
 */
export async function listAuditFacetsForOrg(
  db: Db,
  orgId: string
): Promise<AuditFacetsResult> {
  const [actorRows, targetTypeRows, prefixRows] = await Promise.all([
    db
      .selectDistinct({
        id: users.id,
        name: users.display_name,
        email: users.email,
      })
      .from(audit_log)
      .innerJoin(users, eq(audit_log.user_id, users.id))
      .where(and(eq(audit_log.org_id, orgId), isNotNull(audit_log.user_id))),
    db
      .selectDistinct({ target_type: audit_log.target_type })
      .from(audit_log)
      .where(eq(audit_log.org_id, orgId)),
    db
      .selectDistinct({
        prefix: sql<string>`CASE WHEN position('.' IN ${audit_log.action}) > 0 THEN split_part(${audit_log.action}, '.', 1) || '.' ELSE ${audit_log.action} END`,
      })
      .from(audit_log)
      .where(eq(audit_log.org_id, orgId)),
  ])

  const actors = actorRows
    .map((r) => ({
      id: r.id,
      name: r.name ?? null,
      email: r.email,
    }))
    .sort((a, b) => a.email.localeCompare(b.email))

  const targetTypes = targetTypeRows
    .map((r) => r.target_type)
    .filter((v): v is string => Boolean(v))
    .sort()

  const actionPrefixes = prefixRows
    .map((r) => r.prefix)
    .filter((v): v is string => Boolean(v))
    .sort()

  return { actors, targetTypes, actionPrefixes }
}

/**
 * Batch-loads referenced actors and target entities for a page of audit rows.
 */
export async function resolveAuditEntities(
  db: Db,
  orgId: string,
  rows: AuditLogRow[]
): Promise<AuditResolvedEntities> {
  const userIds = new Set<string>()
  const appIds = new Set<string>()
  const serviceIds = new Set<string>()
  const databaseIds = new Set<string>()
  const projectIds = new Set<string>()
  const installationIds = new Set<string>()
  const githubAppIds = new Set<string>()
  const apiTokenIds = new Set<string>()
  const oauthClientIds = new Set<string>()

  for (const row of rows) {
    if (row.user_id) userIds.add(row.user_id)
    switch (row.target_type) {
      case "app":
      case "secret":
        appIds.add(row.target_id)
        break
      case "service":
        serviceIds.add(row.target_id)
        break
      case "database":
        databaseIds.add(row.target_id)
        break
      case "organization":
      case "cloudflare_connection":
        projectIds.add(row.target_id)
        break
      case "github_installation":
        installationIds.add(row.target_id)
        break
      case "github_app":
        githubAppIds.add(row.target_id)
        break
      case "api_token":
        apiTokenIds.add(row.target_id)
        break
      case "user":
        userIds.add(row.target_id)
        break
      case "cloudflare_oauth_client":
        oauthClientIds.add(row.target_id)
        break
    }
  }

  const [
    userRows,
    appRows,
    serviceRows,
    databaseRows,
    projectRows,
    installationRows,
    githubAppRows,
    apiTokenRows,
    oauthClientRows,
  ] = await Promise.all([
    userIds.size > 0
      ? db
          .select({
            id: users.id,
            display_name: users.display_name,
            email: users.email,
          })
          .from(users)
          .where(inArray(users.id, [...userIds]))
      : Promise.resolve([]),
    appIds.size > 0
      ? db
          .select({ id: apps.id, name: apps.name, slug: apps.slug })
          .from(apps)
          .where(and(eq(apps.project_id, orgId), inArray(apps.id, [...appIds])))
      : Promise.resolve([]),
    serviceIds.size > 0
      ? db
          .select({ id: services.id, name: services.name, slug: services.slug })
          .from(services)
          .where(
            and(
              eq(services.project_id, orgId),
              inArray(services.id, [...serviceIds])
            )
          )
      : Promise.resolve([]),
    databaseIds.size > 0
      ? db
          .select({ id: databases.id, name: databases.name })
          .from(databases)
          .where(
            and(
              eq(databases.project_id, orgId),
              inArray(databases.id, [...databaseIds])
            )
          )
      : Promise.resolve([]),
    projectIds.size > 0
      ? db
          .select({ id: projects.id, name: projects.name, slug: projects.slug })
          .from(projects)
          .where(
            and(eq(projects.id, orgId), inArray(projects.id, [...projectIds]))
          )
      : Promise.resolve([]),
    installationIds.size > 0
      ? db
          .select({
            id: provider_installations.id,
            account_login: provider_installations.account_login,
          })
          .from(provider_installations)
          .where(inArray(provider_installations.id, [...installationIds]))
      : Promise.resolve([]),
    githubAppIds.size > 0
      ? db
          .select({
            id: github_app.id,
            name: github_app.name,
            slug: github_app.slug,
          })
          .from(github_app)
          .where(inArray(github_app.id, [...githubAppIds]))
      : Promise.resolve([]),
    apiTokenIds.size > 0
      ? db
          .select({ id: api_tokens.id, name: api_tokens.name })
          .from(api_tokens)
          .where(
            and(
              inArray(api_tokens.id, [...apiTokenIds]),
              eq(api_tokens.org_id, orgId)
            )
          )
      : Promise.resolve([]),
    oauthClientIds.size > 0
      ? db
          .select({
            id: cloudflare_oauth_client.id,
            client_id: cloudflare_oauth_client.client_id,
          })
          .from(cloudflare_oauth_client)
          .where(inArray(cloudflare_oauth_client.id, [...oauthClientIds]))
      : Promise.resolve([]),
  ])

  return {
    users: new Map(
      userRows.map((u) => [
        u.id,
        { id: u.id, name: u.display_name ?? null, email: u.email },
      ])
    ),
    apps: new Map(appRows.map((a) => [a.id, a])),
    services: new Map(serviceRows.map((s) => [s.id, s])),
    databases: new Map(databaseRows.map((d) => [d.id, d])),
    projects: new Map(projectRows.map((p) => [p.id, p])),
    installations: new Map(installationRows.map((i) => [i.id, i])),
    githubApps: new Map(githubAppRows.map((a) => [a.id, a])),
    apiTokens: new Map(apiTokenRows.map((t) => [t.id, t])),
    oauthClients: new Map(oauthClientRows.map((c) => [c.id, c])),
  }
}

/**
 * Lists audit events for a given user across all orgs, ordered by created_at descending.
 */
export async function listAuditEventsForUser(
  db: Db,
  userId: string,
  opts: {
    limit?: number
    cursor?: number
    actionPrefix?: string
    targetType?: string
  } = {}
): Promise<{
  events: AuditLogRow[]
  nextCursor: number | null
}> {
  const { limit = 50, cursor, actionPrefix, targetType } = opts

  const conditions = [eq(audit_log.user_id, userId)]

  if (actionPrefix) {
    conditions.push(
      ilike(audit_log.action, `${escapeLikePattern(actionPrefix)}%`)
    )
  }

  if (targetType) {
    conditions.push(eq(audit_log.target_type, targetType))
  }

  if (cursor) {
    conditions.push(sql`${audit_log.id} < ${cursor}`)
  }

  const rows = await db
    .select()
    .from(audit_log)
    .where(and(...conditions))
    .orderBy(desc(audit_log.id))
    .limit(limit + 1)

  const events = rows.slice(0, limit)
  const nextCursor =
    rows.length > limit ? (events[events.length - 1]?.id ?? null) : null

  return { events, nextCursor }
}
