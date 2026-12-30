// SPDX-License-Identifier: AGPL-3.0-only
import { resolve4, resolve6 } from "node:dns/promises"
import { and, eq, ne } from "drizzle-orm"
import { app_cloudflare_cdn, cloudflare_tunnel_routes } from "@ploydok/db"
import type { Db } from "@ploydok/db"
import { isCloudflareProxyAddress } from "./cdn-addresses"
import { withTimeout } from "./routing"

/** How visitors reach a hostname. "unknown" when DNS gives no public answer. */
export type DomainAccess = "direct" | "cloudflare" | "tunnel" | "unknown"

export interface DomainAccessRow {
  hostname: string
  access: DomainAccess
  /** The managed CDN uses it, and is removed with it. */
  cdn?: true
  /** Set for a hostname published through a tunnel. */
  tunnel?: "pending" | "configured" | "failed"
}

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
): Promise<DomainAccessRow[]> {
  const [tunnels, sites] = await Promise.all([
    db
      .select({
        hostname: cloudflare_tunnel_routes.hostname,
        status: cloudflare_tunnel_routes.status,
      })
      .from(cloudflare_tunnel_routes)
      .where(eq(cloudflare_tunnel_routes.app_id, appId)),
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
  const published = new Map(tunnels.map((row) => [row.hostname, row.status]))
  const cached = new Set(sites.map((row) => row.hostname))
  const all = new Set([
    ...hostnames,
    ...published.keys(),
    ...cached,
  ])
  return Promise.all(
    [...all].map(async (hostname) => {
      const tunnel = published.get(hostname)
      return {
        hostname,
        // Never look up a tunnel hostname: asking before its record is public
        // makes the resolver remember for 30 minutes that it does not exist.
        access: tunnel ? "tunnel" : await inspect(hostname),
        ...(tunnel && { tunnel }),
        ...(cached.has(hostname) && { cdn: true as const }),
      }
    })
  )
}
