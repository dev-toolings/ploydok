// SPDX-License-Identifier: AGPL-3.0-only
import { eq, isNotNull } from "drizzle-orm"
import { cloudflare_tunnel_routes, type Db } from "@ploydok/db"
import type { CaddyClient } from "../caddy/client"

type TunnelCaddy = Pick<CaddyClient, "setTunnelHosts" | "pruneTunnelRoutes">

/** Make Caddy serve what the database says this app publishes by tunnel. */
export async function publishTunnelHosts(
  db: Db,
  caddy: Pick<TunnelCaddy, "setTunnelHosts">,
  appId: string
): Promise<void> {
  const rows = await db
    .select({ hostname: cloudflare_tunnel_routes.hostname })
    .from(cloudflare_tunnel_routes)
    .where(eq(cloudflare_tunnel_routes.app_id, appId))
  await caddy.setTunnelHosts(
    appId,
    rows.map((row) => row.hostname)
  )
}

/** Rebuild every tunnel route, for example after Caddy lost its config. */
export async function reconcileTunnelHosts(
  db: Db,
  caddy: TunnelCaddy
): Promise<{ hosts: string[]; failed: number }> {
  const rows = await db
    .select({
      appId: cloudflare_tunnel_routes.app_id,
      hostname: cloudflare_tunnel_routes.hostname,
    })
    .from(cloudflare_tunnel_routes)
    .where(isNotNull(cloudflare_tunnel_routes.app_id))
  const byApp = new Map<string, string[]>()
  for (const { appId, hostname } of rows)
    byApp.set(appId!, [...(byApp.get(appId!) ?? []), hostname])
  let failed = 0
  await caddy.pruneTunnelRoutes([...byApp.keys()]).catch(() => failed++)
  for (const [appId, hostnames] of byApp)
    await caddy.setTunnelHosts(appId, hostnames).catch(() => failed++)
  return { hosts: rows.map((row) => row.hostname), failed }
}
