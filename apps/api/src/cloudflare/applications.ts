// SPDX-License-Identifier: AGPL-3.0-only
import { eq } from "drizzle-orm"
import {
  app_cloudflare_cdn,
  apps,
  cloudflare_tunnel_routes,
  cloudflare_tunnels,
  domains,
  type Db,
} from "@ploydok/db"
import type { CloudflareApplication } from "@ploydok/shared"

/** What Cloudflare does for each application, from our own records only. */
export async function listCloudflareApplications(
  db: Db,
  orgId: string
): Promise<CloudflareApplication[]> {
  const inOrg = eq(apps.project_id, orgId)
  const [rows, aliases, sites, routes] = await Promise.all([
    db
      .select({
        id: apps.id,
        name: apps.name,
        status: apps.status,
        domain: apps.domain,
      })
      .from(apps)
      .where(inOrg)
      .orderBy(apps.name),
    db
      .select({ appId: domains.app_id, hostname: domains.hostname })
      .from(domains)
      .innerJoin(apps, eq(apps.id, domains.app_id))
      .where(inOrg)
      .orderBy(domains.hostname),
    db
      .select({ cdn: app_cloudflare_cdn })
      .from(app_cloudflare_cdn)
      .innerJoin(apps, eq(apps.id, app_cloudflare_cdn.app_id))
      .where(inOrg),
    db
      .select({
        appId: cloudflare_tunnel_routes.app_id,
        hostname: cloudflare_tunnel_routes.hostname,
        tunnel: cloudflare_tunnels.name,
      })
      .from(cloudflare_tunnel_routes)
      .innerJoin(
        cloudflare_tunnels,
        eq(cloudflare_tunnels.id, cloudflare_tunnel_routes.tunnel_id)
      )
      .innerJoin(apps, eq(apps.id, cloudflare_tunnel_routes.app_id))
      .where(inOrg)
      .orderBy(cloudflare_tunnel_routes.hostname),
  ])
  return rows.map(({ domain, ...app }) => {
    const cdn = sites.find((site) => site.cdn.app_id === app.id)?.cdn
    const tunnels = routes
      .filter((route) => route.appId === app.id)
      .map(({ hostname, tunnel }) => ({ hostname, tunnel }))
    return {
      ...app,
      hostnames: [
        ...new Set([
          ...(domain ? [domain] : []),
          ...aliases.filter((a) => a.appId === app.id).map((a) => a.hostname),
          ...(cdn && cdn.status !== "disabled" ? [cdn.hostname] : []),
          ...tunnels.map((route) => route.hostname),
        ]),
      ],
      cdn: cdn
        ? {
            hostname: cdn.hostname,
            status: cdn.status,
            error: cdn.last_sync_error ?? cdn.last_purge_error,
            lastPurgedAt: cdn.last_purged_at?.toISOString() ?? null,
          }
        : null,
      tunnels,
    }
  })
}
