// SPDX-License-Identifier: AGPL-3.0-only
import { Hono } from "hono"
import { and, eq, inArray, isNotNull, ne } from "drizzle-orm"
import { z } from "zod"
import {
  apps,
  services,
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
  cloudflareInput,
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
    const sites = await db
      .select({ hostname: app_cloudflare_cdn.hostname })
      .from(app_cloudflare_cdn)
      .innerJoin(apps, eq(apps.id, app_cloudflare_cdn.app_id))
      .where(
        and(eq(apps.project_id, org), ne(app_cloudflare_cdn.status, "disabled"))
      )
    const cached = new Set(sites.map((site) => site.hostname))
    const byId = new Map(cloud.map((row) => [row.id, row]))
    // Account tunnels this workspace did not create stay off the list.
    const tunnels = await Promise.all(
      local.map(
        async ({ tunnel, serviceStatus }): Promise<CloudflareTunnel> => {
          const cf = byId.get(tunnel.id)
          const config = cf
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
            serviceStatus: serviceStatus ?? null,
            routes: linked,
            remoteRouteCount:
              config?.ingress.filter((r) => r.hostname || r.path).length ??
              null,
          }
        }
      )
    )
    return c.json({
      tunnels,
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
    if (!input.install) return c.json({ id, serviceId: null }, 201)
    // A failed local installation leaves the tunnel visible and retryable.
    try {
      const serviceId = await publisher.install(
        id,
        c.get("user").id,
        org,
        input.name,
        remote
      )
      return c.json({ id, serviceId }, 201)
    } catch (err) {
      log.warn({ err, tunnelId: id }, "tunnel connector install failed")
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
      await publisher.install(row.id, user, org, row.name, remote)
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
    const zone = await client.getZone(input.zoneId, row.account_id)
    await publisher.publishRoute(org, row.id, { client, remote, zone }, input)
    return c.json({ ok: true })
  })

  // One step for an app: finds the zone, prepares the workspace tunnel and its
  // connector when they are missing, then publishes the hostname and its DNS.
  router.post("/publications", async (c) => {
    const input = cloudflareInput(
      CloudflarePublicationSchema,
      await c.req.json().catch(() => null)
    )
    return c.json(
      await publisher.publish(c.get("org_id"), c.get("user").id, input)
    )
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
