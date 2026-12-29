// SPDX-License-Identifier: AGPL-3.0-only
import { Hono } from "hono"
import { and, eq, inArray, isNotNull, isNull } from "drizzle-orm"
import { z } from "zod"
import {
  apps,
  services,
  cloudflare_tunnels,
  cloudflare_tunnel_routes,
  type Db,
} from "@ploydok/db"
import {
  CloudflareIdSchema,
  CloudflareHostnameSchema,
  CloudflareTunnelCreateSchema,
  CloudflareTunnelRouteSchema,
  type CloudflareTunnel,
  type CloudflareTunnelRoute,
} from "@ploydok/shared"
import { CloudflareError, type CloudflareFetch } from "../cloudflare/client"
import {
  assertZoneHost,
  cloudflareInput,
  workspaceClient,
} from "../cloudflare/connection"
import {
  changeIngress,
  connectionCounts,
  connectorToken,
  TunnelClient,
  type TunnelConfig,
  type TunnelIngress,
} from "../cloudflare/tunnel-client"
import {
  productionTunnelRuntime,
  type TunnelRuntime,
} from "../cloudflare/runtime"
import type { CloudflareEnv } from "./cloudflare"

export type { TunnelRuntime }
const fallback = { service: "http_status:404" }
const confirmName = z.object({ confirm: z.string().min(1) })
const manualConnector = z
  .object({
    name: CloudflareTunnelCreateSchema.shape.name,
    token: connectorToken,
  })
  .strict()

export function createTunnelRouter(
  db: Db,
  options: {
    fetchFn?: CloudflareFetch
    runtime?: TunnelRuntime
  }
) {
  const router = new Hono<CloudflareEnv>()
  const runtime = options.runtime ?? productionTunnelRuntime(db)

  async function forAccount(org: string, accountId: string) {
    const { client, connection } = await workspaceClient(
      db,
      org,
      options.fetchFn
    )
    if (
      connection.account_id
        ? connection.account_id !== accountId
        : !(await client.listZones(accountId)).length
    )
      throw new CloudflareError("CF_ZONE", 403)
    return { client, connection, remote: new TunnelClient(client, accountId) }
  }

  async function owned(org: string, tunnelId: string) {
    const id = cloudflareInput(z.uuid(), tunnelId)
    const { client, connection } = await workspaceClient(
      db,
      org,
      options.fetchFn
    )
    const [row] = await db
      .select()
      .from(cloudflare_tunnels)
      .where(
        and(
          eq(cloudflare_tunnels.connection_id, connection.id),
          eq(cloudflare_tunnels.id, id)
        )
      )
      .limit(1)
    if (!row) throw new CloudflareError("CF_NOT_FOUND", 404)
    return { row, client, remote: new TunnelClient(client, row.account_id) }
  }

  /**
   * Host header our own route carries at Cloudflare. An interrupted update
   * leaves the row unconfigured with the new app_id and the old origin_host,
   * while the remote route may already target the new app's domain.
   */
  async function liveOrigin(
    org: string,
    saved: typeof cloudflare_tunnel_routes.$inferSelect,
    config: TunnelConfig
  ) {
    if (saved.status === "configured" || !saved.app_id) return saved.origin_host
    const live = config.ingress.find((r) => r.hostname === saved.hostname)
    if (live?.service !== (await runtime.origin())) return saved.origin_host
    const [app] = await db
      .select({ domain: apps.domain })
      .from(apps)
      .where(and(eq(apps.project_id, org), eq(apps.id, saved.app_id)))
      .limit(1)
    return app?.domain && live.originRequest?.httpHostHeader === app.domain
      ? app.domain
      : saved.origin_host
  }

  router.post("/connectors", async (c) => {
    const data = cloudflareInput(
      manualConnector,
      await c.req.json().catch(() => null)
    )
    const serviceId = await runtime.install(
      c.get("org_id"),
      c.get("user").id,
      data.name,
      data.token
    )
    return c.json({ serviceId }, 201)
  })

  router.get("/tunnels", async (c) => {
    const accountId = cloudflareInput(
      CloudflareIdSchema,
      c.req.query("accountId")
    )
    const org = c.get("org_id")
    const { connection, remote } = await forAccount(org, accountId)
    const [cloud, local, targets] = await Promise.all([
      remote.list(),
      db
        .select({ tunnel: cloudflare_tunnels, serviceStatus: services.status })
        .from(cloudflare_tunnels)
        .leftJoin(
          services,
          and(
            eq(services.id, cloudflare_tunnels.service_id),
            eq(services.project_id, org)
          )
        )
        .where(
          and(
            eq(cloudflare_tunnels.connection_id, connection.id),
            eq(cloudflare_tunnels.account_id, accountId)
          )
        ),
      db
        .select({
          id: apps.id,
          name: apps.name,
          domain: apps.domain,
          status: apps.status,
        })
        .from(apps)
        .where(and(eq(apps.project_id, org), isNotNull(apps.domain))),
    ])
    const routes = local.length
      ? await db
          .select()
          .from(cloudflare_tunnel_routes)
          .where(
            inArray(
              cloudflare_tunnel_routes.tunnel_id,
              local.map((t) => t.tunnel.id)
            )
          )
      : []
    const byId = new Map(cloud.map((row) => [row.id, row]))
    const ids = new Set([...byId.keys(), ...local.map((t) => t.tunnel.id)])
    const tunnels = await Promise.all(
      [...ids].map(async (id): Promise<CloudflareTunnel> => {
        const cf = byId.get(id)
        const tracked = local.find((item) => item.tunnel.id === id)
        const config =
          tracked && cf ? await remote.config(id).catch(() => null) : null
        const linked = await Promise.all(
          routes
            .filter((r) => r.tunnel_id === id)
            .map(async (r): Promise<CloudflareTunnelRoute> => {
              const app = targets.find((a) => a.id === r.app_id)
              const ready =
                app &&
                ["running", "serving"].includes(app.status) &&
                app.domain === r.origin_host
              const route = config?.ingress.find(
                (x) => x.hostname === r.hostname
              )
              const published =
                ready &&
                (await runtime.routeHost(app.id).catch(() => undefined))
              return {
                hostname: r.hostname,
                appId: r.app_id,
                zoneId: r.zone_id,
                origin: r.origin_host,
                dnsRecordId: r.dns_record_id,
                requireAccess: !!route?.originRequest?.access?.required,
                status:
                  config &&
                  r.status === "configured" &&
                  route?.originRequest?.httpHostHeader !== r.origin_host
                    ? "drift"
                    : r.status,
                originStatus:
                  published === undefined
                    ? "unknown"
                    : published === r.origin_host
                      ? "ready"
                      : "unavailable",
              }
            })
        )
        return {
          id,
          name: cf?.name ?? tracked!.tunnel.name,
          status: cf?.status ?? "unknown",
          ...(cf ? connectionCounts(cf) : { replicas: 0, connections: 0 }),
          managed: !!tracked,
          serviceId: tracked?.tunnel.service_id ?? null,
          serviceStatus: tracked?.serviceStatus ?? null,
          routes: linked,
          remoteRouteCount:
            config?.ingress.filter((r) => r.hostname || r.path).length ?? null,
        }
      })
    )
    return c.json({
      tunnels,
      applications: targets.filter((app) => !!app.domain),
    })
  })

  async function install(
    id: string,
    user: string,
    org: string,
    name: string,
    remote: TunnelClient
  ) {
    const token = await remote.token(id)
    const serviceId = await runtime.install(org, user, name, token)
    const saved = await db
      .update(cloudflare_tunnels)
      .set({ service_id: serviceId })
      .where(
        and(
          eq(cloudflare_tunnels.id, id),
          isNull(cloudflare_tunnels.service_id)
        )
      )
      .returning({ id: cloudflare_tunnels.id })
    if (!saved.length) {
      await runtime.action(user, serviceId, "delete")
      throw new CloudflareError("CF_CHANGED", 409)
    }
    return serviceId
  }

  router.post("/tunnels", async (c) => {
    const input = cloudflareInput(
      CloudflareTunnelCreateSchema,
      await c.req.json().catch(() => null)
    )
    const org = c.get("org_id")
    const { connection, remote } = await forAccount(org, input.accountId)
    if ((await remote.list()).some((t) => t.name === input.name))
      throw new CloudflareError("CF_CONFLICT", 409)
    const id = await remote.create(input.name)
    try {
      await remote.configure(id, { ingress: [fallback] })
      await db.insert(cloudflare_tunnels).values({
        id,
        connection_id: connection.id,
        account_id: input.accountId,
        name: input.name,
      })
    } catch (error) {
      await remote.remove(id).catch(() => {
        throw new CloudflareError("CF_PARTIAL", 502)
      })
      throw error
    }
    if (!input.install) return c.json({ id, serviceId: null }, 201)
    // A failed local installation leaves the tunnel visible and retryable.
    try {
      const serviceId = await install(
        id,
        c.get("user").id,
        org,
        input.name,
        remote
      )
      return c.json({ id, serviceId }, 201)
    } catch {
      return c.json({ id, serviceId: null, warning: "CF_INSTALL" }, 202)
    }
  })

  router.post("/tunnels/:id/connector", async (c) => {
    const { action } = cloudflareInput(
      z.object({ action: z.enum(["install", "start", "stop"]) }),
      await c.req.json().catch(() => null)
    )
    const org = c.get("org_id")
    const { row, remote } = await owned(org, c.req.param("id"))
    const user = c.get("user").id
    if (action === "install") {
      if (row.service_id) throw new CloudflareError("CF_CONFLICT", 409)
      await install(row.id, user, org, row.name, remote)
    } else {
      if (!row.service_id) throw new CloudflareError("CF_NOT_FOUND", 404)
      await runtime.action(user, row.service_id, action)
    }
    return c.json({ ok: true })
  })

  router.delete("/tunnels/:id", async (c) => {
    const { row, remote } = await owned(c.get("org_id"), c.req.param("id"))
    const body = cloudflareInput(
      confirmName,
      await c.req.json().catch(() => null)
    )
    if (body.confirm !== row.name) throw new CloudflareError("CF_CHANGED", 409)
    const routes = await db
      .select()
      .from(cloudflare_tunnel_routes)
      .where(eq(cloudflare_tunnel_routes.tunnel_id, row.id))
      .limit(1)
    if (routes.length) throw new CloudflareError("CF_IN_USE", 409)
    const live = await remote.read(row.id).catch((err) => {
      if (err instanceof CloudflareError && err.status === 404) return null
      throw err
    })
    if (live && !live.deleted_at) {
      const config = await remote.config(row.id)
      if (
        live.name !== row.name ||
        !["down", "inactive"].includes(live.status) ||
        connectionCounts(live).connections ||
        config.ingress.some((r) => r.hostname || r.path)
      ) {
        throw new CloudflareError("CF_IN_USE", 409)
      }
      await remote.remove(row.id)
    }
    if (row.service_id)
      await runtime.action(c.get("user").id, row.service_id, "delete")
    await db.delete(cloudflare_tunnels).where(eq(cloudflare_tunnels.id, row.id))
    return c.json({ ok: true })
  })

  router.put("/tunnels/:id/routes", async (c) => {
    const input = cloudflareInput(
      CloudflareTunnelRouteSchema,
      await c.req.json().catch(() => null)
    )
    const org = c.get("org_id")
    const { row, client, remote } = await owned(org, c.req.param("id"))
    const [target] = await db
      .select({ domain: apps.domain, status: apps.status })
      .from(apps)
      .where(and(eq(apps.project_id, org), eq(apps.id, input.appId)))
      .limit(1)
    if (
      !target?.domain ||
      !["running", "serving"].includes(target.status) ||
      (await runtime.routeHost(input.appId)) !== target.domain
    ) {
      throw new CloudflareError("CF_ORIGIN", 409)
    }
    const zone = await client.getZone(input.zoneId, row.account_id)
    assertZoneHost(zone, input.hostname)
    const [existing] = await db
      .select()
      .from(cloudflare_tunnel_routes)
      .where(eq(cloudflare_tunnel_routes.hostname, input.hostname))
      .limit(1)
    if (
      existing?.origin_host !== input.previousOrigin ||
      (existing &&
        (existing.tunnel_id !== row.id || existing.zone_id !== zone.id))
    ) {
      throw new CloudflareError("CF_ROUTE_CONFLICT", 409)
    }
    const origin = await runtime.origin()
    const route: TunnelIngress = {
      hostname: input.hostname,
      service: origin,
      originRequest: {
        httpHostHeader: target.domain,
        ...(origin.startsWith("https:")
          ? { originServerName: target.domain }
          : {}),
        ...(input.requireAccess
          ? { access: await remote.accessFor(input.hostname) }
          : {}),
      },
    }
    const dns = {
      zoneId: zone.id,
      hostname: input.hostname,
      origin: row.id + ".cfargotunnel.com",
      ownedId: existing?.dns_record_id ?? null,
    }
    const plan = await client.planProxy(dns)
    const config = await remote.config(row.id)
    const previous = existing ? await liveOrigin(org, existing, config) : null
    const desired = changeIngress(config, input.hostname, previous, route)
    const where = and(
      eq(cloudflare_tunnel_routes.hostname, input.hostname),
      eq(cloudflare_tunnel_routes.tunnel_id, row.id)
    )
    if (!existing) {
      const added = await db
        .insert(cloudflare_tunnel_routes)
        .values({
          hostname: input.hostname,
          tunnel_id: row.id,
          app_id: input.appId,
          zone_id: zone.id,
          origin_host: target.domain,
          status: "pending",
        })
        .onConflictDoNothing()
        .returning()
      if (!added.length) throw new CloudflareError("CF_ROUTE_CONFLICT", 409)
    }
    let applied = false
    try {
      // Record both possible remote origins before the call: the current one,
      // and the requested one through app_id. See liveOrigin.
      if (previous)
        await db
          .update(cloudflare_tunnel_routes)
          .set({
            app_id: input.appId,
            origin_host: previous,
            status: "pending",
          })
          .where(where)
      await remote.configure(row.id, desired)
      applied = true
      await db
        .update(cloudflare_tunnel_routes)
        .set({
          app_id: input.appId,
          origin_host: target.domain,
          status: "pending",
        })
        .where(where)
      const id =
        plan.action === "keep"
          ? (existing?.dns_record_id ?? null)
          : await client.upsertProxiedDnsRecord(dns)
      await db
        .update(cloudflare_tunnel_routes)
        .set({
          dns_record_id: id,
          status: "configured",
        })
        .where(where)
      return c.json({ ok: true })
    } catch (error) {
      await db
        .update(cloudflare_tunnel_routes)
        .set({
          status: "failed",
          // A clear refusal changed nothing remotely: keep the app it serves.
          ...(existing &&
          !applied &&
          error instanceof CloudflareError &&
          [403, 404, 409, 429].includes(error.status)
            ? { app_id: existing.app_id }
            : {}),
        })
        .where(where)
      throw error
    }
  })

  router.delete("/tunnels/:id/routes/:hostname", async (c) => {
    const hostname = cloudflareInput(
      CloudflareHostnameSchema,
      c.req.param("hostname")
    )
    const { row, remote, client } = await owned(
      c.get("org_id"),
      c.req.param("id")
    )
    const input = cloudflareInput(
      confirmName.extend({ deleteDns: z.boolean().default(false) }),
      await c.req.json().catch(() => null)
    )
    if (input.confirm !== hostname) throw new CloudflareError("CF_CHANGED", 409)
    const where = and(
      eq(cloudflare_tunnel_routes.hostname, hostname),
      eq(cloudflare_tunnel_routes.tunnel_id, row.id)
    )
    const [route] = await db
      .select()
      .from(cloudflare_tunnel_routes)
      .where(where)
      .limit(1)
    if (!route) throw new CloudflareError("CF_NOT_FOUND", 404)
    const config: TunnelConfig = await remote.config(row.id)
    const next = changeIngress(
      config,
      hostname,
      await liveOrigin(c.get("org_id"), route, config),
      null
    )
    if (input.deleteDns) {
      if (!route.dns_record_id)
        throw new CloudflareError("CF_DNS_CONFLICT", 409)
      const records = await client.listRecords(route.zone_id, hostname)
      const record = records.find((r) => r.id === route.dns_record_id)
      if (
        record &&
        (record.type !== "CNAME" ||
          record.content !== row.id + ".cfargotunnel.com")
      ) {
        throw new CloudflareError("CF_CHANGED", 409)
      }
      if (record) await client.deleteRecord(route.zone_id, record.id)
    }
    if (next.ingress.length !== config.ingress.length)
      await remote.configure(row.id, next)
    await db.delete(cloudflare_tunnel_routes).where(where)
    return c.json({ ok: true, dnsRetained: !input.deleteDns })
  })
  return router
}
