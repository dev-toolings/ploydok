// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq, inArray, or, sql } from "drizzle-orm"
import type { AnyColumn } from "drizzle-orm/column"
import { apps, domains, services } from "@ploydok/db"
import type { Db } from "@ploydok/db"
import { env } from "../env"
import { domainCollisionCandidates } from "./hostname"
import {
  deriveDefaultAppDomainBase,
  normalizeAppHostname,
} from "./app-domain"
import type { AppDomainCollision } from "./app-domain"

function normalizeClaimedHostname(value: string): string | null {
  const raw = value.trim().toLowerCase()
  if (!raw.startsWith("*.")) return normalizeAppHostname(raw)
  const base = normalizeAppHostname(raw.slice(2))
  return base ? `*.${base}` : null
}

function configuredHost(value: string | null | undefined): string | null {
  const raw = value?.trim()
  if (!raw) return null
  try {
    const parsed = new URL(raw.includes("://") ? raw : `http://${raw}`)
    return normalizeAppHostname(parsed.hostname)
  } catch {
    return null
  }
}

type ReservedHostnames = {
  exact: Set<string>
  wildcardBases: Set<string>
}

/**
 * Hosts owned by the instance must not be claimed by an app. A wildcard
 * reservation is kept separate from exact hosts so `*.apps.example.com`
 * cannot claim the generated namespace while `foo.apps.example.com` remains
 * a valid generated app hostname.
 */
export function reservedPublicHostnames(): ReservedHostnames {
  const exact = new Set<string>()
  const wildcardBases = new Set<string>()
  const addExact = (value: string | null) => {
    if (value) exact.add(value)
  }
  const publicHost = configuredHost(env.PLOYDOK_PUBLIC_HOST)
  if (publicHost) {
    addExact(publicHost)
    wildcardBases.add(publicHost)
    for (const label of ["api", "registry", "adminer"]) {
      addExact(`${label}.${publicHost}`)
    }
  }

  const generatedBase = deriveDefaultAppDomainBase({
    explicitBase: env.PLOYDOK_DOMAIN_BASE,
    publicHost: env.PLOYDOK_PUBLIC_HOST,
  })
  addExact(normalizeAppHostname(generatedBase))
  wildcardBases.add(generatedBase)
  addExact(configuredHost(env.WEB_ORIGIN))
  addExact(configuredHost(env.PLOYDOK_REGISTRY_URL))
  addExact(configuredHost(env.PLOYDOK_REGISTRY_API_URL))
  addExact(configuredHost(env.PLOYDOK_REGISTRY_PUSH_URL))
  return { exact, wildcardBases }
}

function isReservedHostname(hostname: string): boolean {
  const reserved = reservedPublicHostnames()
  return (
    reserved.exact.has(hostname) ||
    (hostname.startsWith("*.") &&
      (reserved.wildcardBases.has(hostname.slice(2)) ||
        [...reserved.exact].some((host) => domainCollisionCandidates(host).includes(hostname))))
  )
}

export class DomainCollisionError extends Error {
  readonly code = "DOMAIN_CONFLICT"
  readonly collisions: AppDomainCollision[]

  constructor(collisions: AppDomainCollision[]) {
    super("Hostname is already in use")
    this.name = "DomainCollisionError"
    this.collisions = collisions
  }
}

export class InvalidAppDomainError extends Error {
  readonly code = "INVALID_DOMAIN"

  constructor() {
    super("Domain must be a hostname without a path, port, or credentials")
    this.name = "InvalidAppDomainError"
  }
}

/**
 * Serializes all domain ownership changes for the same hostname. PostgreSQL's
 * advisory lock lets app, service, and custom-domain transactions share one
 * race boundary even though the legacy owners live in separate tables.
 */
export async function lockDomain(db: Db, hostname: string): Promise<void> {
  const candidate = db as unknown as {
    execute?: (query: unknown) => Promise<unknown>
  }
  if (typeof candidate.execute === "function") {
    for (const candidateHostname of domainCollisionCandidates(hostname).sort()) {
      await candidate.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${candidateHostname}, 0))`
      )
    }
  }
}

function hostnameCondition(
  column: AnyColumn,
  candidates: string[],
  wildcardRequested: boolean
) {
  return or(
    ...candidates.flatMap((candidate) => {
      if (wildcardRequested && candidate.startsWith("*.")) {
        return [
          sql`lower(${column}) = ${candidate}`,
          sql`lower(${column}) like ${`%.${candidate.slice(2)}`} and lower(${column}) not like ${`%.%.${candidate.slice(2)}`}`,
        ]
      }
      return [sql`lower(${column}) = ${candidate}`]
    })
  )
}

/**
 * Preview domains a hostname would shadow: an app previews under <base> and
 * publishes pr-<n>.<base>, so <base>, *.<base> and pr-<n>.<base> are claimed
 * by it. Mirrors previewDomainBase (webhook-handlers/pull-request.ts).
 */
async function findPreviewClaims(
  db: Db,
  hostname: string,
  excludeAppId: string | undefined
): Promise<AppDomainCollision[]> {
  const claimed = new Set([hostname.replace(/^(\*|pr-\d+)\./, "")])
  claimed.add(hostname)
  const rows = await db
    .select({
      id: apps.id,
      slug: apps.slug,
      preview_wildcard: apps.preview_wildcard,
    })
    .from(apps)
    .where(
      and(
        eq(apps.preview_enabled, true),
        inArray(
          sql`coalesce(nullif(${apps.preview_wildcard}, ''), 'preview.' || ${apps.slug})`,
          [...claimed]
        )
      )
    )
    .limit(32)
  return rows
    .filter((row) => row.id !== excludeAppId)
    .map((row) => ({
      row,
      base: row.preview_wildcard || `preview.${row.slug}`,
    }))
    .filter(({ base }) => claimed.has(base))
    .map(({ row, base }) => ({
      resource: "app" as const,
      resourceId: row.id,
      hostname: base,
    }))
}

export async function findDomainCollisions(
  db: Db,
  rawHostname: string,
  opts: { excludeAppId?: string } = {}
): Promise<AppDomainCollision[]> {
  const hostname = normalizeClaimedHostname(rawHostname)
  if (!hostname) throw new InvalidAppDomainError()
  if (isReservedHostname(hostname)) {
    return [{ resource: "domain", resourceId: "instance", hostname }]
  }
  const candidates = domainCollisionCandidates(hostname)
  const wildcardRequested = hostname.startsWith("*.")

  const [previewClaims, appRows, domainRows, serviceRows] = await Promise.all([
    findPreviewClaims(db, hostname, opts.excludeAppId),
    db
      .select({ id: apps.id, hostname: apps.domain })
      .from(apps)
      .where(hostnameCondition(apps.domain, candidates, wildcardRequested))
      .limit(32),
    db
      .select({ id: domains.id, appId: domains.app_id, hostname: domains.hostname })
      .from(domains)
      .where(hostnameCondition(domains.hostname, candidates, wildcardRequested))
      .limit(32),
    db
      .select({ id: services.id, hostname: services.domain })
      .from(services)
      .where(hostnameCondition(services.domain, candidates, wildcardRequested))
      .limit(32),
  ])

  return [
    ...previewClaims,
    ...appRows
      .filter((row) => row.id !== opts.excludeAppId && row.hostname)
      .map((row) => ({
        resource: "app" as const,
        resourceId: row.id,
        hostname: row.hostname!,
      })),
    ...domainRows
      .filter((row) => row.appId !== opts.excludeAppId)
      .map((row) => ({
      resource: "domain" as const,
      resourceId: row.id,
      hostname: row.hostname,
      })),
    ...serviceRows
      .filter((row) => row.hostname)
      .map((row) => ({
        resource: "service" as const,
        resourceId: row.id,
        hostname: row.hostname!,
      })),
  ]
}

export async function assertDomainAvailable(
  db: Db,
  rawHostname: string,
  opts: { excludeAppId?: string } = {}
): Promise<string> {
  const hostname = normalizeClaimedHostname(rawHostname)
  if (!hostname) throw new InvalidAppDomainError()
  const collisions = await findDomainCollisions(db, hostname, opts)
  if (collisions.length > 0) throw new DomainCollisionError(collisions)
  return hostname
}

export function isUniqueDomainConstraintError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false
  const record = error as Record<string, unknown>
  const message = String(record.message ?? "")
  const constraint = String(record.constraint ?? "")
  return (
    record.code === "23505" &&
    (constraint.includes("apps_domain_unique") ||
      message.includes("apps_domain_unique") ||
      constraint.includes("domains_hostname_unique") ||
      message.includes("domains_hostname_unique"))
  )
}

export async function withDomainLock<T>(
  db: Db,
  rawHostname: string,
  operation: (lockedDb: Db, hostname: string) => Promise<T>
): Promise<T> {
  const hostname = normalizeClaimedHostname(rawHostname)
  if (!hostname) throw new InvalidAppDomainError()
  return db.transaction(async (tx) => {
    const lockedDb = tx as unknown as Db
    await lockDomain(lockedDb, hostname)
    return operation(lockedDb, hostname)
  })
}

export function isDomainInCandidates(
  hostname: string,
  target: string
): boolean {
  return domainCollisionCandidates(hostname).includes(target)
}
