// SPDX-License-Identifier: AGPL-3.0-only
import { Hono } from "hono"
import { z } from "zod"
import { eq } from "drizzle-orm"
import { app_cloudflare_cdn, apps, type Db } from "@ploydok/db"
import {
  getAppForUser,
  getAppForOwner,
  listDomainsForApp,
} from "@ploydok/db/queries"
import {
  CdnConfigSchema,
  cloudflareMinimumTtl,
  CloudflareManagedCdnSchema,
  type CdnConfig,
  type CloudflareManagedCdn,
  type CloudflareManagedCdnStatus,
} from "@ploydok/shared"
import { requireScope } from "../auth/require-scope"
import type { AuthUser } from "../auth/middleware"
import { CaddyClient } from "../caddy/client"
import {
  CloudflareClient,
  CloudflareError,
  cloudflareFailure,
  type CloudflareFetch,
} from "../cloudflare/client"
import {
  assertZoneHost,
  checkConnection,
  cloudflareInput,
  getOrgCloudflareConnection,
  saveConnection,
  workspaceClient,
} from "../cloudflare/connection"
import { purgeCloudflareForApp } from "../cloudflare/purge"
import { syncAppDomainAliases } from "../domains/routing"
import { caddyStaticRootForApp } from "../worker/handlers/build-static"

function getUser(c: { get: (key: string) => unknown }): AuthUser {
  return c.get("user") as AuthUser
}

// Lets an owner stop using Cloudflare here once it refuses access to the zone.
const localDisable = z.object({ disable_locally: z.boolean().default(false) })

export interface CdnRouterOptions {
  cloudflareFetch?: CloudflareFetch
}

const caddyClient = new CaddyClient(
  Bun.env["CADDY_ADMIN_URL"] ?? "http://127.0.0.1:2020"
)

function parseHeaderConfig(value: string | null): Record<string, string> {
  if (!value) return {}
  try {
    const parsed = JSON.parse(value) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {}
    }
    const headers: Record<string, string> = {}
    for (const [key, headerValue] of Object.entries(parsed)) {
      if (typeof headerValue === "string") headers[key] = headerValue
    }
    return headers
  } catch {
    return {}
  }
}

function serializeCdnConfig(app: typeof apps.$inferSelect): CdnConfig {
  return {
    mode: app.cdn_mode,
    cache_ttl_s: app.cdn_cache_ttl_s ?? 300,
    cache_paths: app.cdn_cache_paths ?? [],
    compression: app.cdn_compression,
    image_optim: app.cdn_image_optim,
    headers: parseHeaderConfig(app.cdn_headers),
    external_provider:
      app.cdn_external_provider === "cloudflare" ? "cloudflare" : null,
  }
}

async function syncCdnToCaddy(
  db: Db,
  app: typeof apps.$inferSelect
): Promise<void> {
  if (!app.domain) return

  if (app.build_method === "static") {
    const site = {
      root: caddyStaticRootForApp(app.id),
      spaFallback: app.static_spa_fallback,
    }
    await caddyClient.upsertStaticRoute({
      ...site,
      appId: app.id,
      host: app.domain,
      cdn: app,
    })
    const aliases = await syncAppDomainAliases({
      db,
      appId: app.id,
      static: site,
      caddy: caddyClient,
      cdn: app,
    })
    if (aliases.errors.length) throw new CloudflareError("CF_CADDY", 502)
    return
  }

  const upstream =
    (await caddyClient.getUpstream(app.id)) ??
    (app.container_id
      ? {
          host: app.container_id,
          port: app.healthcheck_port ?? app.runtime_port ?? 3000,
        }
      : null)

  if (!upstream) return

  await caddyClient.setUpstream(
    app.id,
    app.domain,
    { host: upstream.host, port: upstream.port },
    { cdn: app }
  )

  const domains = await listDomainsForApp(db, app.id)
  for (const domain of domains) {
    const domainUpstream = await caddyClient.getUpstream(`domain-${domain.id}`)
    if (!domainUpstream) continue
    await caddyClient.upsertRoute({
      host: domain.hostname,
      upstream: `${domainUpstream.host}:${domainUpstream.port}`,
      appId: `domain-${domain.id}`,
      middlewares: { cdn: app },
    })
  }
}

async function getCloudflareStatus(
  db: Db,
  appId: string
): Promise<CloudflareManagedCdnStatus> {
  const rows = await db
    .select({ cdn: app_cloudflare_cdn })
    .from(app_cloudflare_cdn)
    .where(eq(app_cloudflare_cdn.app_id, appId))
    .limit(1)
  const row = rows[0]?.cdn
  if (!row) {
    return {
      configured: false,
      zone_id: null,
      zone_name: null,
      hostname: null,
      origin: null,
      status: null,
      sync_step: null,
      last_purge_error: null,
      last_purged_at: null,
      last_sync_error: null,
      synced_at: null,
      dns_record_id: null,
      ruleset_rule_id: null,
    }
  }

  return {
    configured: row.status === "configured",
    zone_id: row.zone_id,
    zone_name: row.zone_name,
    hostname: row.hostname,
    origin: row.origin,
    status: row.status,
    sync_step: row.sync_step,
    last_purge_error: row.last_purge_error,
    last_purged_at: row.last_purged_at?.toISOString() ?? null,
    last_sync_error: row.last_sync_error,
    synced_at: row.synced_at?.toISOString() ?? null,
    dns_record_id: row.dns_record_id,
    ruleset_rule_id: row.ruleset_rule_id,
  }
}

type App = typeof apps.$inferSelect

async function prepareCloudflare(
  db: Db,
  app: App,
  input: CloudflareManagedCdn,
  fetchFn?: CloudflareFetch
) {
  const prior = await getCloudflareStatus(db, app.id)
  const connection = await getOrgCloudflareConnection(db, app.project_id)
  if (input.api_token && connection)
    throw new CloudflareError("CF_USE_WORKSPACE", 409)
  if (!input.api_token && !connection)
    throw new CloudflareError("CF_CONNECT_FIRST")
  const client = input.api_token
    ? new CloudflareClient(input.api_token, fetchFn)
    : (await workspaceClient(db, app.project_id, fetchFn)).client
  const checked = input.api_token ? await checkConnection(client) : null
  const zone = await client.getZone(input.zone_id, connection?.account_id)
  assertZoneHost(zone, input.hostname)
  if (
    input.cache_ttl_s > 0 &&
    input.cache_ttl_s < cloudflareMinimumTtl(zone.plan)
  ) {
    throw new CloudflareError("CF_TTL")
  }
  const same = prior.zone_id === zone.id && prior.hostname === input.hostname
  if (prior.status && prior.status !== "disabled" && !same) {
    throw new CloudflareError("CF_DISABLE_FIRST", 409)
  }
  const dns = {
    zoneId: zone.id,
    hostname: input.hostname,
    origin: input.origin,
    ownedId: same ? prior.dns_record_id : null,
  }
  const plan = await client.planProxy(dns)
  return { client, prior, connection, checked, zone, dns, plan, same }
}

async function applyCloudflare(
  db: Db,
  app: App,
  user: AuthUser,
  input: CloudflareManagedCdn,
  prepared: Awaited<ReturnType<typeof prepareCloudflare>>,
  retry = false
) {
  const { client, prior, checked, zone, dns, plan, same } = prepared
  const connection =
    prepared.connection ??
    (await saveConnection(
      db,
      app.project_id,
      user.id,
      input.api_token!,
      checked!
    ))
  const where = eq(app_cloudflare_cdn.app_id, app.id)
  const continuing = retry && prior.status === "failed" && same
  const resumeCaddy =
    continuing && prior.sync_step === "caddy" && plan.action === "keep"
  const resumeDns =
    continuing && prior.sync_step === "dns" && !!prior.ruleset_rule_id
  let step: "cache" | "dns" | "caddy" = resumeCaddy
    ? "caddy"
    : resumeDns
      ? "dns"
      : "cache"
  const next = {
    connection_id: connection.id,
    zone_id: zone.id,
    zone_name: zone.name,
    hostname: input.hostname,
    origin: input.origin,
    status: "syncing" as const,
    last_sync_error: null,
    updated_at: new Date(),
    sync_step: step,
    ...(!same
      ? {
          dns_record_id: null,
          ruleset_id: null,
          ruleset_rule_id: null,
          last_purge_error: null,
          last_purged_at: null,
        }
      : {}),
  }
  const updated = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(apps)
      .set({
        cdn_mode: "external",
        cdn_cache_ttl_s: input.cache_ttl_s,
        cdn_cache_paths: input.cache_paths,
        cdn_compression: false,
        cdn_image_optim: false,
        cdn_headers: Object.keys(input.headers).length
          ? JSON.stringify(input.headers)
          : null,
        cdn_external_provider: "cloudflare",
        updated_at: new Date(),
      })
      .where(eq(apps.id, app.id))
      .returning()
    if (!row) throw new CloudflareError("CF_NOT_FOUND", 404)
    await tx
      .insert(app_cloudflare_cdn)
      .values({ app_id: app.id, ...next })
      .onConflictDoUpdate({ target: app_cloudflare_cdn.app_id, set: next })
    return row
  })
  try {
    if (step === "cache") {
      const rule = await client.upsertCacheRule({
        appId: app.id,
        zoneId: zone.id,
        hostname: input.hostname,
        origin: input.origin,
        config: input,
      })
      await db
        .update(app_cloudflare_cdn)
        .set({
          ruleset_id: rule.rulesetId,
          ruleset_rule_id: rule.ruleId,
          sync_step: "dns",
        })
        .where(where)
      step = "dns"
    }
    if (step === "dns") {
      const id =
        plan.action === "keep"
          ? dns.ownedId
          : await client.upsertProxiedDnsRecord(dns)
      await db
        .update(app_cloudflare_cdn)
        .set({ dns_record_id: id, sync_step: "caddy" })
        .where(where)
      step = "caddy"
    }
    await syncCdnToCaddy(db, updated)
    await db
      .update(app_cloudflare_cdn)
      .set({
        status: "configured",
        last_sync_error: null,
        sync_step: null,
        synced_at: new Date(),
        updated_at: new Date(),
      })
      .where(where)
  } catch (error) {
    await db
      .update(app_cloudflare_cdn)
      .set({
        status: "failed",
        sync_step: step,
        updated_at: new Date(),
        last_sync_error:
          step === "caddy" ? "CF_CADDY" : cloudflareFailure(error),
      })
      .where(where)
  }
  const cloudflare = await getCloudflareStatus(db, app.id)
  return {
    ...serializeCdnConfig(updated),
    cloudflare,
    ready: cloudflare.configured,
    ...(cloudflare.last_sync_error
      ? { warning: cloudflare.last_sync_error }
      : {}),
  }
}

export function createCdnRouter(db: Db, opts: CdnRouterOptions = {}): Hono {
  const router = new Hono()
  router.onError((error, c) => {
    if (error instanceof CloudflareError) {
      return c.json(
        { error: { code: error.code, message: error.code } },
        error.status
      )
    }
    throw error
  })

  router.get("/:id/cdn", requireScope("apps:read"), async (c) => {
    const user = getUser(c)
    const appId = c.req.param("id")!

    const app = await getAppForUser(db, appId, user.id)
    if (!app) {
      return c.json(
        { error: { code: "NOT_FOUND", message: "App not found" } },
        404
      )
    }

    const status =
      app.cdn_mode === "external" ? await getCloudflareStatus(db, app.id) : null
    return c.json({
      ...serializeCdnConfig(app),
      ready: status?.configured ?? true,
      ...(status?.last_sync_error ? { warning: status.last_sync_error } : {}),
    })
  })

  router.get("/:id/cdn/cloudflare", requireScope("apps:read"), async (c) => {
    const user = getUser(c)
    const appId = c.req.param("id")!

    const app = await getAppForUser(db, appId, user.id)
    if (!app) {
      return c.json(
        { error: { code: "NOT_FOUND", message: "App not found" } },
        404
      )
    }

    return c.json(await getCloudflareStatus(db, app.id))
  })

  router.post(
    "/:id/cdn/cloudflare/preview",
    requireScope("admin:*"),
    async (c) => {
      const app = await getAppForOwner(db, c.req.param("id")!, getUser(c).id)
      if (!app) throw new CloudflareError("CF_NOT_FOUND", 404)
      const input = cloudflareInput(
        CloudflareManagedCdnSchema,
        await c.req.json().catch(() => null)
      )
      const { zone, plan } = await prepareCloudflare(
        db,
        app,
        input,
        opts.cloudflareFetch
      )
      return c.json({
        zone: zone.name,
        action: plan.action,
        type: plan.type,
        hostname: input.hostname,
        origin: input.origin,
        ttl: input.cache_ttl_s,
        paths: input.cache_paths,
      })
    }
  )

  router.put("/:id/cdn/cloudflare", requireScope("admin:*"), async (c) => {
    const user = getUser(c)
    const app = await getAppForOwner(db, c.req.param("id")!, user.id)
    if (!app) throw new CloudflareError("CF_NOT_FOUND", 404)
    const input = cloudflareInput(
      CloudflareManagedCdnSchema,
      await c.req.json().catch(() => null)
    )
    const prepared = await prepareCloudflare(
      db,
      app,
      input,
      opts.cloudflareFetch
    )
    const result = await applyCloudflare(db, app, user, input, prepared)
    return c.json(result, result.ready ? 200 : 202)
  })

  router.post(
    "/:id/cdn/cloudflare/sync",
    requireScope("admin:*"),
    async (c) => {
      const user = getUser(c)
      const app = await getAppForOwner(db, c.req.param("id")!, user.id)
      if (!app) throw new CloudflareError("CF_NOT_FOUND", 404)
      const status = await getCloudflareStatus(db, app.id)
      if (
        !status.zone_id ||
        app.cdn_mode !== "external" ||
        status.status === "disabled"
      ) {
        throw new CloudflareError("CF_NOT_CONFIGURED", 409)
      }
      const input = cloudflareInput(CloudflareManagedCdnSchema, {
        zone_id: status.zone_id,
        zone_name: status.zone_name,
        hostname: status.hostname,
        origin: status.origin,
        cache_ttl_s: app.cdn_cache_ttl_s ?? 7200,
        cache_paths: app.cdn_cache_paths ?? [],
        cache_all: true,
        headers: parseHeaderConfig(app.cdn_headers),
      })
      const prepared = await prepareCloudflare(
        db,
        app,
        input,
        opts.cloudflareFetch
      )
      const result = await applyCloudflare(db, app, user, input, prepared, true)
      return c.json(result, result.ready ? 200 : 202)
    }
  )

  router.post(
    "/:id/cdn/cloudflare/purge",
    requireScope("admin:*"),
    async (c) => {
      const app = await getAppForOwner(db, c.req.param("id")!, getUser(c).id)
      if (!app) throw new CloudflareError("CF_NOT_FOUND", 404)
      const ok = await purgeCloudflareForApp(db, app.id, {
        fetchFn: opts.cloudflareFetch,
        reportError: true,
      })
      if (!ok) throw new CloudflareError("CF_NOT_CONFIGURED", 409)
      return c.json({ ok })
    }
  )

  router.put("/:id/cdn", requireScope("apps:write"), async (c) => {
    const user = getUser(c)
    const appId = c.req.param("id")!

    const app = await getAppForUser(db, appId, user.id)
    if (!app) {
      return c.json(
        { error: { code: "NOT_FOUND", message: "App not found" } },
        404
      )
    }

    let body: unknown
    try {
      body = await c.req.json()
    } catch (err) {
      return c.json(
        { error: { code: "VALIDATION_ERROR", message: String(err) } },
        400
      )
    }

    const parsed = CdnConfigSchema.and(localDisable).safeParse(body)
    if (!parsed.success) {
      return c.json(
        {
          error: {
            code: "VALIDATION_ERROR",
            message: parsed.error.message,
          },
        },
        400
      )
    }

    const config = parsed.data
    if (config.mode === "external") {
      return c.json(
        {
          error: {
            code: "VALIDATION_ERROR",
            message: "Use the Cloudflare configuration route for external CDN",
          },
        },
        400
      )
    }

    let remoteRefusal: string | null = null
    if (app.cdn_mode === "external") {
      if (
        (user.token_scopes && !user.token_scopes.includes("admin:*")) ||
        !(await getAppForOwner(db, app.id, user.id))
      )
        throw new CloudflareError("CF_PERMISSION", 403)
      const current = await getCloudflareStatus(db, app.id)
      if (current.zone_id && current.status !== "disabled") {
        try {
          const { client } = await workspaceClient(
            db,
            app.project_id,
            opts.cloudflareFetch
          )
          await client.disableCacheRule(current.zone_id, app.id)
        } catch (error) {
          const refused =
            error instanceof CloudflareError &&
            [403, 404].includes(error.status)
          if (!config.disable_locally || !refused) {
            await db
              .update(app_cloudflare_cdn)
              .set({
                status: "failed",
                sync_step: "disable",
                last_sync_error: cloudflareFailure(error),
              })
              .where(eq(app_cloudflare_cdn.app_id, app.id))
            throw error
          }
          remoteRefusal = error.code
        }
        await db
          .update(app_cloudflare_cdn)
          .set({
            status: "disabled",
            last_sync_error: remoteRefusal,
            sync_step: null,
            updated_at: new Date(),
          })
          .where(eq(app_cloudflare_cdn.app_id, app.id))
      }
    }

    const [updated] = await db
      .update(apps)
      .set({
        cdn_mode: config.mode,
        cdn_cache_ttl_s: config.cache_ttl_s,
        cdn_cache_paths: config.cache_paths,
        cdn_compression: config.compression,
        cdn_image_optim: config.image_optim,
        cdn_headers:
          Object.keys(config.headers).length > 0
            ? JSON.stringify(config.headers)
            : null,
        cdn_external_provider: null,
        updated_at: new Date(),
      })
      .where(eq(apps.id, appId))
      .returning()

    if (!updated) {
      return c.json(
        { error: { code: "NOT_FOUND", message: "App not found" } },
        404
      )
    }

    const remoteNotice = remoteRefusal ? { remote_rule_may_remain: true } : {}
    try {
      await syncCdnToCaddy(db, updated)
    } catch (err) {
      return c.json(
        {
          ...serializeCdnConfig(updated),
          ...remoteNotice,
          ready: false,
          warning: err instanceof Error ? err.message : "Caddy sync failed",
        },
        202
      )
    }

    return c.json({
      ...serializeCdnConfig(updated),
      ...remoteNotice,
      ready: true,
    })
  })

  return router
}
