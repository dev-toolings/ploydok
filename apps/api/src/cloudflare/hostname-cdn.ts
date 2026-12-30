// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq } from "drizzle-orm"
import { app_cloudflare_cdn, apps, type Db } from "@ploydok/db"
import { syncAppRoutes } from "../caddy/app-routes"
import { CaddyClient } from "../caddy/client"
import { childLogger } from "../logger"
import { cloudflareFailure, CloudflareError, type CloudflareClient } from "./client"

const log = childLogger("hostname-cdn")

export type CdnSite = typeof app_cloudflare_cdn.$inferSelect

/**
 * The CDN settings that stop making sense when a hostname goes away. Refuses
 * with CF_CDN_ATTACHED until the caller confirms, so that a script cannot skip
 * the warning of the interface. A disabled CDN is only a leftover: no warning.
 */
export async function hostnameCdn(
  db: Db,
  org: string,
  hostname: string,
  confirmed: boolean
): Promise<CdnSite[]> {
  const rows = await db
    .select({ site: app_cloudflare_cdn })
    .from(app_cloudflare_cdn)
    .innerJoin(apps, eq(apps.id, app_cloudflare_cdn.app_id))
    .where(
      and(eq(apps.project_id, org), eq(app_cloudflare_cdn.hostname, hostname))
    )
  const sites = rows.map((row) => row.site)
  if (!confirmed && sites.some((site) => site.status !== "disabled"))
    throw new CloudflareError("CF_CDN_ATTACHED", 409)
  return sites
}

/** Remove the cache rule, and the DNS record when the CDN created it. */
export async function removeCdnObjects(
  client: CloudflareClient,
  site: CdnSite
): Promise<void> {
  await client.removeCacheRule(site.zone_id, site.app_id)
  if (!site.dns_record_id) return
  const records = await client.listRecords(site.zone_id, site.hostname)
  const record = records.find((r) => r.id === site.dns_record_id)
  if (record?.content.toLowerCase() === site.origin.toLowerCase())
    await client.deleteRecord(site.zone_id, record.id)
}

/**
 * Remove the CDN of a hostname, before the hostname itself. A refusal by
 * Cloudflare stops everything here: the CDN shows as failed, the hostname
 * still works and the same action can be repeated.
 */
export async function removeHostnameCdn(
  db: Db,
  client: CloudflareClient,
  sites: CdnSite[]
): Promise<void> {
  for (const site of sites) {
    const active = site.status !== "disabled"
    const where = eq(app_cloudflare_cdn.app_id, site.app_id)
    try {
      await removeCdnObjects(client, site)
      if (active) await client.purgeHostname(site.zone_id, site.hostname)
    } catch (error) {
      // Already off: its rule does nothing, so it must not block the removal.
      if (!active) continue
      await db
        .update(app_cloudflare_cdn)
        .set({
          status: "failed",
          sync_step: "disable",
          last_sync_error: cloudflareFailure(error),
          updated_at: new Date(),
        })
        .where(where)
      throw error
    }
    const app = await db.transaction(async (tx) => {
      await tx.delete(app_cloudflare_cdn).where(where)
      if (!active) return
      const [updated] = await tx
        .update(apps)
        .set({
          cdn_mode: "off",
          cdn_cache_ttl_s: 300,
          cdn_cache_paths: null,
          cdn_headers: null,
          cdn_external_provider: null,
          updated_at: new Date(),
        })
        .where(and(eq(apps.id, site.app_id), eq(apps.cdn_mode, "external")))
        .returning()
      return updated
    })
    if (!app) continue
    // Only the CDN headers are left there: reconciliation repeats this write.
    await syncAppRoutes(db, app, new CaddyClient()).catch((err: unknown) =>
      log.warn({ err, appId: app.id }, "caddy: CDN headers not removed yet")
    )
  }
}
