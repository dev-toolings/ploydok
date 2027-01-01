// SPDX-License-Identifier: AGPL-3.0-only
import { randomBytes } from "node:crypto"
import { and, eq, isNull, sql } from "drizzle-orm"
import {
  apps,
  cloudflare_tunnel_routes,
  cloudflare_tunnels,
  domains,
  projects,
  services,
  type Db,
} from "@ploydok/db"
import {
  cloudflareZoneForHostname,
  type CloudflarePublicationInput,
  type CloudflareTunnelRouteInput,
  type CloudflareZone,
} from "@ploydok/shared"
import {
  CloudflareError,
  DOMAIN_RECORD_MARK,
  cloudflareFailure,
  type CloudflareClient,
  type CloudflareFetch,
} from "./client"
import { assertZoneHost, workspaceClient } from "./connection"
import {
  createDomainRecords,
  hasPublicAddress,
  removeDomainRecords,
  type DomainDnsResult,
  type DomainRow,
} from "./domain-records"
import { hostnameCdn, removeHostnameCdn } from "./hostname-cdn"
import type { TunnelRuntime } from "./runtime"
import {
  changeIngress,
  removeTunnelRoute,
  TunnelClient,
  type TunnelIngress,
} from "./tunnel-client"

/** How long a publication may wait for Cloudflare before it answers. */
const LIVE_TIMEOUT_MS = 30_000
const fallback = { service: "http_status:404" }

/** Everything that puts an app behind a Cloudflare tunnel, or takes it out. */
export function tunnelPublisher(
  db: Db,
  runtime: TunnelRuntime,
  fetchFn?: CloudflareFetch
) {
  /** An app without a live route would only publish an error page. */
  async function servedDomain(org: string, appId: string): Promise<string> {
    const [target] = await db
      .select({ domain: apps.domain, status: apps.status })
      .from(apps)
      .where(and(eq(apps.project_id, org), eq(apps.id, appId)))
      .limit(1)
    if (
      !target?.domain ||
      !["running", "serving"].includes(target.status) ||
      (await runtime.routeHost(appId)) !== target.domain
    ) {
      throw new CloudflareError("CF_ORIGIN", 409)
    }
    return target.domain
  }

  async function savedRoute(hostname: string) {
    const [route] = await db
      .select()
      .from(cloudflare_tunnel_routes)
      .where(eq(cloudflare_tunnel_routes.hostname, hostname))
      .limit(1)
    return route
  }

  async function createTunnel(
    remote: TunnelClient,
    connectionId: string,
    accountId: string,
    name: string
  ) {
    const id = await remote.create(name)
    try {
      await remote.configure(id, { ingress: [fallback] })
      await db.insert(cloudflare_tunnels).values({
        id,
        connection_id: connectionId,
        account_id: accountId,
        name,
      })
    } catch (error) {
      await remote.remove(id).catch(() => {
        throw new CloudflareError("CF_PARTIAL", 502)
      })
      throw error
    }
    return { id, name }
  }

  async function claimInstall(id: string, resume = false) {
    const claimed = await db
      .update(cloudflare_tunnels)
      .set({ installing_at: new Date(), last_install_error: null })
      .where(
        and(
          eq(cloudflare_tunnels.id, id),
          isNull(cloudflare_tunnels.service_id),
          isNull(cloudflare_tunnels.deleting_at),
          resume
            ? sql`${cloudflare_tunnels.installing_at} is not null`
            : isNull(cloudflare_tunnels.installing_at)
        )
      )
      .returning({ id: cloudflare_tunnels.id })
    return claimed.length > 0
  }

  async function failInstall(id: string, error: unknown) {
    await db
      .update(cloudflare_tunnels)
      .set({
        installing_at: null,
        last_install_error: cloudflareFailure(error),
      })
      .where(
        and(
          eq(cloudflare_tunnels.id, id),
          isNull(cloudflare_tunnels.service_id)
        )
      )
  }

  async function install(
    id: string,
    user: string,
    org: string,
    name: string,
    remote: TunnelClient,
    resume = false
  ) {
    if (!(await claimInstall(id, resume))) {
      const [row] = await db
        .select({
          service_id: cloudflare_tunnels.service_id,
          deleting_at: cloudflare_tunnels.deleting_at,
        })
        .from(cloudflare_tunnels)
        .where(eq(cloudflare_tunnels.id, id))
        .limit(1)
      if (row?.service_id) return row.service_id
      throw new CloudflareError("CF_CONFLICT", 409)
    }
    let serviceId: string | undefined
    try {
      const token = await remote.token(id)
      serviceId = await runtime.install(org, user, name, token)
      const saved = await db
        .update(cloudflare_tunnels)
        .set({
          service_id: serviceId,
          installing_at: null,
          last_install_error: null,
        })
        .where(
          and(
            eq(cloudflare_tunnels.id, id),
            isNull(cloudflare_tunnels.service_id),
            isNull(cloudflare_tunnels.deleting_at)
          )
        )
        .returning({ id: cloudflare_tunnels.id })
      if (!saved.length) {
        await runtime.action(user, serviceId, "delete")
        throw new CloudflareError("CF_CHANGED", 409)
      }
      return serviceId
    } catch (error) {
      if (serviceId) {
        const [row] = await db
          .select({ service_id: cloudflare_tunnels.service_id })
          .from(cloudflare_tunnels)
          .where(eq(cloudflare_tunnels.id, id))
          .limit(1)
        if (row?.service_id !== serviceId)
          await runtime.action(user, serviceId, "delete").catch(() => undefined)
      }
      await failInstall(id, error)
      throw error
    }
  }

  async function publishRoute(
    org: string,
    tunnelId: string,
    at: {
      client: CloudflareClient
      remote: TunnelClient
      zone: CloudflareZone
    },
    input: Omit<CloudflareTunnelRouteInput, "zoneId">
  ): Promise<void> {
    const { client, remote, zone } = at
    const [tunnel] = await db
      .select({ deleting_at: cloudflare_tunnels.deleting_at })
      .from(cloudflare_tunnels)
      .where(eq(cloudflare_tunnels.id, tunnelId))
      .limit(1)
    if (!tunnel || tunnel.deleting_at)
      throw new CloudflareError("CF_CONFLICT", 409)
    const domain = await servedDomain(org, input.appId)
    assertZoneHost(zone, input.hostname)
    const existing = await savedRoute(input.hostname)
    if (
      existing?.origin_host !== input.previousOrigin ||
      (existing &&
        (existing.tunnel_id !== tunnelId || existing.zone_id !== zone.id))
    ) {
      throw new CloudflareError("CF_ROUTE_CONFLICT", 409)
    }
    const route: TunnelIngress = {
      hostname: input.hostname,
      service: await runtime.origin(),
      originRequest: {
        // Also marks the route as ours: see changeIngress.
        httpHostHeader: input.hostname,
        ...(input.requireAccess
          ? { access: await remote.accessFor(input.hostname) }
          : {}),
      },
    }
    const dns = {
      zoneId: zone.id,
      hostname: input.hostname,
      origin: tunnelId + ".cfargotunnel.com",
      ownedId: existing?.dns_record_id ?? null,
    }
    const plan = await client.planProxy(dns)
    const config = await remote.config(tunnelId)
    const desired = changeIngress(config, input.hostname, !!existing, route)
    const where = and(
      eq(cloudflare_tunnel_routes.hostname, input.hostname),
      eq(cloudflare_tunnel_routes.tunnel_id, tunnelId)
    )
    if (!existing) {
      const added = await db
        .insert(cloudflare_tunnel_routes)
        .values({
          hostname: input.hostname,
          tunnel_id: tunnelId,
          app_id: input.appId,
          zone_id: zone.id,
          origin_host: domain,
          status: "pending",
        })
        .onConflictDoNothing()
        .returning()
      if (!added.length) throw new CloudflareError("CF_ROUTE_CONFLICT", 409)
    }
    // Caddy decides which app answers, so this alone switches the app.
    const serve = async () => {
      await db
        .update(cloudflare_tunnel_routes)
        .set({ app_id: input.appId, origin_host: domain })
        .where(where)
      if (existing?.app_id && existing.app_id !== input.appId)
        await runtime.publish(existing.app_id)
      await runtime.publish(input.appId)
    }
    try {
      await db
        .update(cloudflare_tunnel_routes)
        .set({ status: "pending" })
        .where(where)
      // Never expose an app before its Access rule is in place, and never drop
      // that rule while the previous app still answers.
      if (!input.requireAccess) await serve()
      await remote.configure(tunnelId, desired)
      if (input.requireAccess) await serve()
      const id =
        plan.action === "keep"
          ? (existing?.dns_record_id ?? null)
          : await client.upsertProxiedDnsRecord(dns)
      await db
        .update(cloudflare_tunnel_routes)
        .set({ dns_record_id: id, status: "configured" })
        .where(where)
    } catch (error) {
      await db
        .update(cloudflare_tunnel_routes)
        .set({ status: "failed" })
        .where(where)
      throw error
    }
  }

  /** The tunnel all apps of a workspace share, with a connector that runs. */
  async function workspaceTunnel(
    org: string,
    user: string,
    remote: TunnelClient,
    connectionId: string,
    accountId: string,
    wanted?: string
  ): Promise<string> {
    return db.transaction(async (tx) => {
      // Two first publications at once must not create two tunnels.
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${"cloudflare-tunnel:" + org}, 0))`
      )
      const [cloud, rows] = await Promise.all([
        remote.list(),
        db
          .select({ tunnel: cloudflare_tunnels, status: services.status })
          .from(cloudflare_tunnels)
          .leftJoin(services, eq(services.id, cloudflare_tunnels.service_id))
          .where(
            and(
              eq(cloudflare_tunnels.connection_id, connectionId),
              eq(cloudflare_tunnels.account_id, accountId),
              isNull(cloudflare_tunnels.deleting_at)
            )
          )
          .orderBy(cloudflare_tunnels.created_at),
      ])
      const usable = rows.filter((row) =>
        wanted
          ? row.tunnel.id === wanted
          : cloud.some((live) => live.id === row.tunnel.id)
      )
      const found = usable.find((row) => row.status === "running") ?? usable[0]
      if (wanted && !found) throw new CloudflareError("CF_NOT_FOUND", 404)
      let tunnel: { id: string; name: string } | undefined = found?.tunnel
      if (!tunnel) {
        const [project] = await db
          .select({ slug: projects.slug })
          .from(projects)
          .where(eq(projects.id, org))
          .limit(1)
        const slug = (project?.slug ?? "")
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .slice(0, 40)
          .replace(/^-|-$/g, "")
        const base = "ploydok" + (slug && "-" + slug)
        const name = cloud.some((live) => live.name === base)
          ? `${base}-${randomBytes(3).toString("hex")}`
          : base
        tunnel = await createTunnel(remote, connectionId, accountId, name)
      }
      try {
        if (!found?.tunnel.service_id) {
          if (found?.tunnel.installing_at)
            throw new CloudflareError("CF_CONFLICT", 409)
          await install(tunnel.id, user, org, tunnel.name, remote)
        } else if (found.status === "stopped" || found.status === "failed")
          await runtime.action(user, found.tunnel.service_id, "start")
      } catch {
        // The tunnel stays, so the next attempt starts from here.
        throw new CloudflareError("CF_INSTALL", 502)
      }
      return tunnel.id
    })
  }

  /** True once a visitor gets the app: name known, connector connected. */
  async function isLive(
    remote: TunnelClient,
    tunnelId: string,
    hostname: string,
    zone: string
  ): Promise<boolean> {
    const deadline = Date.now() + LIVE_TIMEOUT_MS
    if (!(await runtime.waitForDns(hostname, zone, deadline))) return false
    do {
      const tunnel = await remote.read(tunnelId).catch(() => null)
      if (tunnel && ["healthy", "degraded"].includes(tunnel.status)) return true
      await Bun.sleep(1_000)
    } while (Date.now() < deadline)
    return false
  }

  /**
   * Publish a hostname of an app in one step. A hostname that was a direct
   * custom domain of the same app moves to the tunnel.
   */
  async function publish(
    org: string,
    user: string,
    input: CloudflarePublicationInput
  ): Promise<{ live: boolean }> {
    const { appId, hostname } = input
    await servedDomain(org, appId)
    const { client, connection } = await workspaceClient(db, org, fetchFn)
    const zone = cloudflareZoneForHostname(
      (await client.listZones(connection.account_id)).filter(
        (item) => item.status === "active"
      ),
      hostname
    )
    if (!zone?.accountId) throw new CloudflareError("CF_ZONE")
    const [existing, [direct]] = await Promise.all([
      savedRoute(hostname),
      db.select().from(domains).where(eq(domains.hostname, hostname)).limit(1),
    ])
    if (
      (existing?.app_id && existing.app_id !== appId) ||
      (direct && direct.app_id !== appId)
    )
      throw new CloudflareError("CF_ROUTE_CONFLICT", 409)
    // Its origin is this server: it cannot follow the hostname to the tunnel.
    const cdn = direct
      ? await hostnameCdn(db, org, hostname, !!input.removeCdn)
      : []
    if (!existing) {
      // Before any change: a tunnel needs this name for itself.
      const records = await client.listRecords(zone.id, hostname)
      if (
        records.some(
          (record) =>
            !cdn.some((site) => site.dns_record_id === record.id) &&
            (!direct || record.comment !== DOMAIN_RECORD_MARK + direct.id)
        )
      )
        throw new CloudflareError("CF_DNS_CONFLICT", 409)
    }
    const remote = new TunnelClient(client, zone.accountId)
    const tunnelId = await workspaceTunnel(
      org,
      user,
      remote,
      connection.id,
      zone.accountId,
      existing?.tunnel_id
    )
    // Retrying must not silently drop an Access rule set on the other page.
    const requireAccess =
      input.requireAccess ??
      (!!existing &&
        !!(await remote.config(tunnelId)).ingress.find(
          (rule) => rule.hostname === hostname
        )?.originRequest?.access?.required)
    await removeHostnameCdn(db, client, cdn)
    if (direct) await removeDomainRecords(client, direct)
    try {
      await publishRoute(
        org,
        tunnelId,
        { client, remote, zone },
        {
          appId,
          hostname,
          requireAccess,
          ...(existing && { previousOrigin: existing.origin_host }),
        }
      )
    } catch (error) {
      if (direct) await createDomainRecords(db, org, direct, { fetchFn })
      throw error
    }
    if (direct) {
      await db.delete(domains).where(eq(domains.id, direct.id))
      await runtime.dropDomain(direct.id)
    }
    return { live: await isLive(remote, tunnelId, hostname, zone.name) }
  }

  /** Take a hostname offline, with the DNS record that led to it. */
  async function unpublish(
    org: string,
    hostname: string,
    { appId, removeCdn = false }: { appId?: string; removeCdn?: boolean } = {}
  ): Promise<boolean> {
    const route = await savedRoute(hostname)
    if (!route || (appId && route.app_id !== appId)) return false
    const { client, connection } = await workspaceClient(db, org, fetchFn)
    const [tunnel] = await db
      .select()
      .from(cloudflare_tunnels)
      .where(
        and(
          eq(cloudflare_tunnels.id, route.tunnel_id),
          eq(cloudflare_tunnels.connection_id, connection.id)
        )
      )
      .limit(1)
    if (!tunnel) return false
    if (tunnel.deleting_at) throw new CloudflareError("CF_CONFLICT", 409)
    await removeHostnameCdn(
      db,
      client,
      await hostnameCdn(db, org, hostname, removeCdn)
    )
    await removeTunnelRoute(
      client,
      new TunnelClient(client, tunnel.account_id),
      route,
      !!route.dns_record_id
    )
    await db
      .delete(cloudflare_tunnel_routes)
      .where(eq(cloudflare_tunnel_routes.hostname, hostname))
    if (route.app_id) await runtime.publish(route.app_id)
    return true
  }

  /** Point a custom domain here, after taking it out of its tunnel if needed. */
  async function serveDirectly(
    org: string,
    appId: string,
    domain: DomainRow,
    publicHost?: string
  ): Promise<DomainDnsResult> {
    if (!hasPublicAddress(publicHost)) return "skipped"
    try {
      await unpublish(org, domain.hostname, { appId })
    } catch {
      return "failed"
    }
    return createDomainRecords(db, org, domain, {
      fetchFn,
      ...(publicHost && { publicHost }),
    })
  }

  return {
    createTunnel,
    install,
    publish,
    publishRoute,
    serveDirectly,
    unpublish,
  }
}
