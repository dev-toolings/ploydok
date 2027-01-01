// SPDX-License-Identifier: AGPL-3.0-only
import { Hono } from "hono"
import { and, eq, inArray, isNotNull, ne } from "drizzle-orm"
import { z } from "zod"
import {
  apps,
  services,
  cloudflare_connections,
  cloudflare_tunnels,
  cloudflare_tunnel_routes,
  app_cloudflare_cdn,
  type Db,
} from "@ploydok/db"
import {
  CloudflareIdSchema,
  CloudflareHostnameSchema,
  CloudflarePublicationSchema,
  CloudflareTunnelCreateSchema,
  CloudflareTunnelRouteSchema,
  type CloudflareTunnel,
  type CloudflareTunnelRoute,
} from "@ploydok/shared"
import { CloudflareError, type CloudflareFetch } from "../cloudflare/client"
import {
  accountClient,
  clearTunnelsCache,
  cloudflareInput,
  listCachedTunnels,
  workspaceClient,
} from "../cloudflare/connection"
import { hostnameCdn, removeHostnameCdn } from "../cloudflare/hostname-cdn"
import { tunnelPublisher } from "../cloudflare/publications"
import {
  connectionCounts,
  connectorToken,
  removeTunnelRoute,
  TunnelClient,
} from "../cloudflare/tunnel-client"
import {
  productionTunnelRuntime,
  type TunnelRuntime,
} from "../cloudflare/runtime"
import type { CloudflareEnv } from "./cloudflare"
import { childLogger } from "../logger"

export type { TunnelRuntime }
const log = childLogger("cloudflare.tunnels")
const confirmName = z.object({ confirm: z.string().min(1) })
const deletingNow = new Set<string>()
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
  const publisher = tunnelPublisher(db, runtime, options.fetchFn)

  async function forAccount(org: string, accountId: string) {
    const { client, connection } = await accountClient(
      db,
      org,
      accountId,
      options.fetchFn
    )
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

  async function listRemoteTunnels(
    org: string,
    connectionId: string,
    accountId: string,
    remote: TunnelClient,
    refresh: boolean
  ) {
    if (options.fetchFn) return remote.list()
    return listCachedTunnels(
      `${org}:${connectionId}:${accountId}`,
      refresh,
      () => remote.list()
    )
  }

  router.post("/connectors", async (c) => {
    const data = cloudflareInput(
      manualConnector,
      await c.req.json().catch(() => null)
    )
    const org = c.get("org_id")
    const serviceId = await runtime.install(
      org,
      c.get("user").id,
      data.name,
      data.token
    )
    clearTunnelsCache(org)
    return c.json({ serviceId }, 201)
  })

  router.get("/tunnels", async (c) => {
    const accountId = cloudflareInput(
      CloudflareIdSchema,
      c.req.query("accountId")
    )
    const refresh = c.req.query("refresh") === "1"
    const org = c.get("org_id")
    const { connection, remote } = await forAccount(org, accountId)
    const [local, targets, sites] = await Promise.all([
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
      db
        .select({ hostname: app_cloudflare_cdn.hostname })
        .from(app_cloudflare_cdn)
        .innerJoin(apps, eq(apps.id, app_cloudflare_cdn.app_id))
        .where(
          and(
            eq(apps.project_id, org),
            ne(app_cloudflare_cdn.status, "disabled")
          )
        ),
    ])
    const bypassCache = refresh || local.some((t) => !!t.tunnel.deleting_at)
    const [cloud, routes] = await Promise.all([
      listRemoteTunnels(org, connection.id, accountId, remote, bypassCache),
      local.length
        ? db
            .select()
            .from(cloudflare_tunnel_routes)
            .where(
              inArray(
                cloudflare_tunnel_routes.tunnel_id,
                local.map((t) => t.tunnel.id)
              )
            )
        : Promise.resolve([]),
    ])
    const cached = new Set(sites.map((site) => site.hostname))
    const byId = new Map(cloud.map((row) => [row.id, row]))
    // Account tunnels this workspace did not create stay off the list.
    const tunnels = await Promise.all(
      local.map(
        async ({ tunnel, serviceStatus }): Promise<CloudflareTunnel> => {
          if (tunnel.deleting_at) void finishTunnelDelete(tunnel.id)
          const cf = byId.get(tunnel.id)
          const config =
            cf && !tunnel.deleting_at
              ? await remote.config(tunnel.id).catch((err) => {
                  log.warn(
                    { err, tunnelId: tunnel.id },
                    "tunnel config unavailable"
                  )
                  return null
                })
              : null
          const linked = await Promise.all(
            routes
              .filter((r) => r.tunnel_id === tunnel.id)
              .map(async (r): Promise<CloudflareTunnelRoute> => {
                const app = targets.find((a) => a.id === r.app_id)
                const ready = app && ["running", "serving"].includes(app.status)
                const route = config?.ingress.find(
                  (x) => x.hostname === r.hostname
                )
                const published =
                  ready &&
                  (await runtime.tunnelHosts(app.id).catch((err) => {
                    log.warn(
                      { err, appId: app.id, hostname: r.hostname },
                      "tunnel hosts unavailable"
                    )
                    return undefined
                  }))
                return {
                  hostname: r.hostname,
                  appId: r.app_id,
                  zoneId: r.zone_id,
                  origin: r.origin_host,
                  dnsRecordId: r.dns_record_id,
                  requireAccess: !!route?.originRequest?.access?.required,
                  cdn: cached.has(r.hostname),
                  status:
                    config &&
                    r.status === "configured" &&
                    route?.originRequest?.httpHostHeader !== r.hostname
                      ? "drift"
                      : r.status,
                  originStatus:
                    published === undefined
                      ? "unknown"
                      : published && published.includes(r.hostname)
                        ? "ready"
                        : "unavailable",
                }
              })
          )
          return {
            id: tunnel.id,
            name: cf?.name ?? tunnel.name,
            status: cf?.status ?? "unknown",
            ...(cf ? connectionCounts(cf) : { replicas: 0, connections: 0 }),
            managed: true,
            serviceId: tunnel.service_id,
            serviceStatus: tunnel.deleting_at
              ? "deleting"
              : (serviceStatus ?? null),
            deleting: !!tunnel.deleting_at,
            routes: linked,
            remoteRouteCount:
              config?.ingress.filter((r) => r.hostname || r.path).length ??
              null,
          }
        }
      )
    )
    const owned = new Set(local.map((row) => row.tunnel.id))
    return c.json({
      tunnels,
      foreign: cloud
        .filter((row) => !owned.has(row.id))
        .map((row) => ({
          id: row.id,
          name: row.name,
          status: row.status,
        })),
      applications: targets.filter((app) => !!app.domain),
    })
  })

  router.post("/tunnels", async (c) => {
    const input = cloudflareInput(
      CloudflareTunnelCreateSchema,
      await c.req.json().catch(() => null)
    )
    const org = c.get("org_id")
    const { connection, remote } = await forAccount(org, input.accountId)
    if ((await remote.list()).some((t) => t.name === input.name))
      throw new CloudflareError("CF_CONFLICT", 409)
    const { id } = await publisher.createTunnel(
      remote,
      connection.id,
      input.accountId,
      input.name
    )
    clearTunnelsCache(org, input.accountId)
    if (!input.install) return c.json({ id, serviceId: null }, 201)
    // The tunnel is already listed. Connector install continues after the reply.
    const userId = c.get("user").id
    void publisher
      .install(id, userId, org, input.name, remote)
      .catch((err) => {
        log.warn({ err, tunnelId: id }, "tunnel connector install failed")
      })
      .finally(() => clearTunnelsCache(org, input.accountId))
    return c.json({ id, serviceId: null }, 202)
  })

  router.post("/tunnels/:id/connector", async (c) => {
    const { action } = cloudflareInput(
      z.object({ action: z.enum(["install", "start", "stop"]) }),
      await c.req.json().catch(() => null)
    )
    const org = c.get("org_id")
    const { row, remote } = await owned(org, c.req.param("id"))
    if (row.deleting_at) throw new CloudflareError("CF_CONFLICT", 409)
    const user = c.get("user").id
    if (action === "install") {
      if (row.service_id) throw new CloudflareError("CF_CONFLICT", 409)
      await publisher.install(row.id, user, org, row.name, remote)
    } else {
      if (!row.service_id) throw new CloudflareError("CF_NOT_FOUND", 404)
      await runtime.action(user, row.service_id, action)
    }
    clearTunnelsCache(org, row.account_id)
    return c.json({ ok: true })
  })

  async function finishTunnelDelete(tunnelId: string, userId?: string) {
    if (deletingNow.has(tunnelId)) return
    deletingNow.add(tunnelId)
    let remoteGone = false
    try {
      const [row] = await db
        .select({
          tunnel: cloudflare_tunnels,
          orgId: cloudflare_connections.org_id,
          ownerId: cloudflare_connections.created_by_user_id,
        })
        .from(cloudflare_tunnels)
        .innerJoin(
          cloudflare_connections,
          eq(cloudflare_connections.id, cloudflare_tunnels.connection_id)
        )
        .where(eq(cloudflare_tunnels.id, tunnelId))
        .limit(1)
      if (!row?.tunnel.deleting_at) return
      const actor = userId ?? row.ownerId
      if (!actor) throw new CloudflareError("CF_NOT_FOUND", 404)
      const { remote } = await forAccount(row.orgId, row.tunnel.account_id)
      const live = await remote.read(row.tunnel.id).catch((err) => {
        if (err instanceof CloudflareError && err.status === 404) return null
        throw err
      })
      if (!live || live.deleted_at) remoteGone = true
      else {
        await remote.remove(row.tunnel.id)
        remoteGone = true
      }
      let serviceId = row.tunnel.service_id
      if (!serviceId) {
        const [fresh] = await db
          .select({ service_id: cloudflare_tunnels.service_id })
          .from(cloudflare_tunnels)
          .where(eq(cloudflare_tunnels.id, row.tunnel.id))
          .limit(1)
        serviceId = fresh?.service_id ?? null
      }
      if (serviceId) await runtime.action(actor, serviceId, "delete")
      await db
        .delete(cloudflare_tunnels)
        .where(eq(cloudflare_tunnels.id, row.tunnel.id))
      clearTunnelsCache(row.orgId, row.tunnel.account_id)
    } catch (err) {
      log.warn({ err, tunnelId }, "tunnel delete failed")
      if (!remoteGone) {
        await db
          .update(cloudflare_tunnels)
          .set({ deleting_at: null })
          .where(eq(cloudflare_tunnels.id, tunnelId))
      }
    } finally {
      deletingNow.delete(tunnelId)
    }
  }

  router.delete("/tunnels/:id", async (c) => {
    const { row, remote } = await owned(c.get("org_id"), c.req.param("id"))
    const body = cloudflareInput(
      confirmName,
      await c.req.json().catch(() => null)
    )
    if (body.confirm !== row.name) throw new CloudflareError("CF_CHANGED", 409)
    if (row.deleting_at) return c.json({ ok: true, deleting: true }, 202)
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
    }
    await db
      .update(cloudflare_tunnels)
      .set({ deleting_at: new Date() })
      .where(eq(cloudflare_tunnels.id, row.id))
    clearTunnelsCache(c.get("org_id"), row.account_id)
    void finishTunnelDelete(row.id, c.get("user").id)
    return c.json({ ok: true, deleting: true }, 202)
  })

  router.put("/tunnels/:id/routes", async (c) => {
    const input = cloudflareInput(
      CloudflareTunnelRouteSchema,
      await c.req.json().catch(() => null)
    )
    const org = c.get("org_id")
    const { row, client, remote } = await owned(org, c.req.param("id"))
    if (row.deleting_at) throw new CloudflareError("CF_CONFLICT", 409)
    const zone = await client.getZone(input.zoneId, row.account_id)
    await publisher.publishRoute(org, row.id, { client, remote, zone }, input)
    clearTunnelsCache(org, row.account_id)
    return c.json({ ok: true })
  })

  // One step for an app: finds the zone, prepares the workspace tunnel and its
  // connector when they are missing, then publishes the hostname and its DNS.
  router.post("/publications", async (c) => {
    const input = cloudflareInput(
      CloudflarePublicationSchema,
      await c.req.json().catch(() => null)
    )
    const result = await publisher.publish(
      c.get("org_id"),
      c.get("user").id,
      input
    )
    clearTunnelsCache(c.get("org_id"))
    return c.json(result)
  })

  router.delete("/publications/:hostname", async (c) => {
    const hostname = cloudflareInput(
      CloudflareHostnameSchema,
      c.req.param("hostname")
    )
    const removeCdn = c.req.query("remove_cdn") === "true"
    if (!(await publisher.unpublish(c.get("org_id"), hostname, { removeCdn })))
      throw new CloudflareError("CF_NOT_FOUND", 404)
    return c.json({ ok: true })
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
      confirmName.extend({
        deleteDns: z.boolean().default(false),
        removeCdn: z.boolean().default(false),
      }),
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
    await removeHostnameCdn(
      db,
      client,
      await hostnameCdn(db, c.get("org_id"), hostname, input.removeCdn)
    )
    await removeTunnelRoute(client, remote, route, input.deleteDns)
    await db.delete(cloudflare_tunnel_routes).where(where)
    if (route.app_id) await runtime.publish(route.app_id)
    return c.json({ ok: true, dnsRetained: !input.deleteDns })
  })
  return router
}
