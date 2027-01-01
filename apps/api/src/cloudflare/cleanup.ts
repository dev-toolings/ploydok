// SPDX-License-Identifier: AGPL-3.0-only
import { eq, sql } from "drizzle-orm"
import {
  app_cloudflare_cdn,
  apps,
  cloudflare_tunnel_routes,
  cloudflare_tunnels,
  domains,
  type Db,
} from "@ploydok/db"
import { CloudflareError, cloudflareFailure, type CloudflareFetch } from "./client"
import { getOrgCloudflareConnection, workspaceClient } from "./connection"
import { removeDomainRecords } from "./domain-records"
import { removeCdnObjects } from "./hostname-cdn"
import { removeTunnelRoute, TunnelClient } from "./tunnel-client"

/**
 * Remove what Ploydok created at Cloudflare for an app that is being deleted:
 * tunnel routes, cache rule and DNS records. Records that existed before, or
 * that somebody changed since, stay. Returns one line per leftover, so that the
 * owner knows what to remove by hand. Never throws: Cloudflare being down must
 * not block a deletion.
 */
export async function removeAppFromCloudflare(
  db: Db,
  appId: string,
  fetchFn?: CloudflareFetch
): Promise<string[]> {
  const [app] = await db
    .select({ org: apps.project_id })
    .from(apps)
    .where(eq(apps.id, appId))
    .limit(1)
  if (!app) return []
  const [routes, [site], custom] = await Promise.all([
    db
      .select({ route: cloudflare_tunnel_routes, tunnel: cloudflare_tunnels })
      .from(cloudflare_tunnel_routes)
      .innerJoin(
        cloudflare_tunnels,
        eq(cloudflare_tunnels.id, cloudflare_tunnel_routes.tunnel_id)
      )
      .where(eq(cloudflare_tunnel_routes.app_id, appId)),
    db
      .select()
      .from(app_cloudflare_cdn)
      .where(eq(app_cloudflare_cdn.app_id, appId))
      .limit(1),
    db.select().from(domains).where(eq(domains.app_id, appId)),
  ])
  if (!routes.length && !site && !custom.length) return []
  if (!(await getOrgCloudflareConnection(db, app.org)))
    return site ? [`${site.hostname}: CF_CONNECT_FIRST`] : []

  const leftovers: string[] = []
  const attempt = async (name: string, task: () => Promise<unknown>) => {
    try {
      await task()
    } catch (error) {
      if (error instanceof CloudflareError && error.status === 404) return
      leftovers.push(`${name}: ${cloudflareFailure(error)}`)
    }
  }
  const connect = async () =>
    (await workspaceClient(db, app.org, fetchFn)).client

  for (const { route, tunnel } of routes)
    await attempt(route.hostname, async () => {
      const client = await connect()
      const remote = new TunnelClient(client, tunnel.account_id)
      await db.transaction(async (tx) => {
        // Cloudflare replaces the whole tunnel configuration: two apps deleted
        // at once would each put the route of the other one back.
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${"cloudflare-tunnel-config:" + route.tunnel_id}, 0))`
        )
        await removeTunnelRoute(client, remote, route, !!route.dns_record_id)
        await tx
          .delete(cloudflare_tunnel_routes)
          .where(eq(cloudflare_tunnel_routes.hostname, route.hostname))
      })
    })
  if (site)
    await attempt(site.hostname, async () => {
      await removeCdnObjects(await connect(), site)
    })
  for (const domain of custom)
    await attempt(domain.hostname, async () =>
      removeDomainRecords(await connect(), domain)
    )
  return leftovers
}
