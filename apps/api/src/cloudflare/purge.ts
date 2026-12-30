// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq } from "drizzle-orm"
import {
  apps,
  app_cloudflare_cdn,
  cloudflare_connections,
  type Db,
} from "@ploydok/db"
import { workspaceClient } from "./connection"
import { childLogger } from "../logger"
import {
  CloudflareError,
  cloudflareFailure,
  type CloudflareFetch,
} from "./client"

const log = childLogger("cloudflare")

export async function purgeCloudflareForApp(
  db: Db,
  appId: string,
  opts: {
    fetchFn?: CloudflareFetch | undefined
    reportError?: boolean
    paths?: string[] | undefined
  } = {}
): Promise<boolean> {
  try {
    const rows = await db
      .select({ cdn: app_cloudflare_cdn, orgId: apps.project_id })
      .from(app_cloudflare_cdn)
      .innerJoin(apps, eq(apps.id, app_cloudflare_cdn.app_id))
      .innerJoin(
        cloudflare_connections,
        eq(app_cloudflare_cdn.connection_id, cloudflare_connections.id)
      )
      .where(
        and(
          eq(app_cloudflare_cdn.app_id, appId),
          eq(apps.cdn_mode, "external"),
          eq(apps.cdn_external_provider, "cloudflare"),
          eq(apps.project_id, cloudflare_connections.org_id)
        )
      )
      .limit(1)
    const row = rows[0]
    if (!row || row.cdn.status !== "configured") return false

    try {
      const { client } = await workspaceClient(db, row.orgId, opts.fetchFn)
      await client.purgeHostname(
        row.cdn.zone_id,
        row.cdn.hostname,
        opts.paths
      )
    } catch (error) {
      await db
        .update(app_cloudflare_cdn)
        .set({ last_purge_error: cloudflareFailure(error) })
        .where(eq(app_cloudflare_cdn.app_id, appId))
      throw error
    }
    await db
      .update(app_cloudflare_cdn)
      .set({ last_purged_at: new Date(), last_purge_error: null })
      .where(eq(app_cloudflare_cdn.app_id, appId))
    return true
  } catch (err) {
    if (opts.reportError)
      throw err instanceof CloudflareError
        ? err
        : new CloudflareError("CF_UNAVAILABLE", 502)
    log.warn(
      { reason: cloudflareFailure(err), appId },
      "cloudflare purge failed"
    )
    return false
  }
}
