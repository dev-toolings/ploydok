// SPDX-License-Identifier: AGPL-3.0-only
import { resolve4, resolve6 } from "node:dns/promises"
import { and, eq, ne } from "drizzle-orm"
import { app_cloudflare_cdn, cloudflare_tunnel_routes } from "@ploydok/db"
import type { Db } from "@ploydok/db"
import { isCloudflareProxyAddress } from "./cdn-addresses"
import { withTimeout } from "./routing"

/** How visitors reach a hostname. "unknown" when DNS gives no public answer. */
export type DomainAccess = "direct" | "cloudflare" | "tunnel" | "unknown"

type Resolve = (hostname: string) => Promise<string[]>

export async function inspectDomainAccess(
  hostname: string,
  resolvers: Resolve[] = [resolve4, resolve6]
): Promise<DomainAccess> {
  if (hostname === "localhost" || hostname.endsWith(".localhost"))
    return "unknown"
  const answers = await Promise.allSettled(
    resolvers.map((resolve) => withTimeout(resolve(hostname), 1_500))
  )
  const addresses = answers.flatMap((answer) =>
    answer.status === "fulfilled" ? answer.value : []
  )
  if (addresses.length === 0) return "unknown"
  return addresses.every(isCloudflareProxyAddress) ? "cloudflare" : "direct"
}

/**
 * A tunnel and a proxied record both answer with Cloudflare addresses. Only our
 * own records tell them apart, and they also name hostnames that are managed on
 * the Cloudflare page rather than in the domains table.
 */
export async function listDomainAccess(
  db: Db,
  appId: string,
  hostnames: string[],
  inspect: (hostname: string) => Promise<DomainAccess> = inspectDomainAccess
): Promise<Array<{ hostname: string; access: DomainAccess }>> {
  const [tunnels, sites] = await Promise.all([
    db
      .select({ hostname: cloudflare_tunnel_routes.hostname })
      .from(cloudflare_tunnel_routes)
      .where(
        and(
          eq(cloudflare_tunnel_routes.app_id, appId),
          eq(cloudflare_tunnel_routes.status, "configured")
        )
      ),
    db
      .select({ hostname: app_cloudflare_cdn.hostname })
      .from(app_cloudflare_cdn)
      .where(
        and(
          eq(app_cloudflare_cdn.app_id, appId),
          ne(app_cloudflare_cdn.status, "disabled")
        )
      ),
  ])
  const tunnelHosts = new Set(tunnels.map((row) => row.hostname))
  const all = new Set([
    ...hostnames,
    ...tunnelHosts,
    ...sites.map((row) => row.hostname),
  ])
  return Promise.all(
    [...all].map(async (hostname) => ({
      hostname,
      access: tunnelHosts.has(hostname)
        ? ("tunnel" as const)
        : await inspect(hostname),
    }))
  )
}
