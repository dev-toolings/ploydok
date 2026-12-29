// SPDX-License-Identifier: AGPL-3.0-only
//
// Keeps Cloudflare OAuth grants alive. A workspace that does not call
// Cloudflare for weeks would let its refresh token lapse, and the next deploy
// would fail to purge its cache. Renewing once a day avoids that, and shows a
// grant revoked at Cloudflare within a day instead of at the next incident.

import { and, eq, lt } from "drizzle-orm"
import { cloudflare_oauth_grants } from "@ploydok/db"
import type { Db } from "@ploydok/db"
import {
  cloudflareFailure,
  type CloudflareFetch,
} from "../../cloudflare/client"
import { getOAuthClientRow, grantAccessToken } from "../../cloudflare/oauth"
import { childLogger } from "../../logger"

const log = childLogger("cron.cloudflare.grants")

const TICK_MS = 60 * 60 * 1000
const MAX_AGE_MS = 24 * 60 * 60 * 1000

let _timer: ReturnType<typeof setInterval> | null = null

export async function refreshCloudflareGrants(
  db: Db,
  fetchFn?: CloudflareFetch
): Promise<{ refreshed: number; failed: number }> {
  const result = { refreshed: 0, failed: 0 }
  const client = await getOAuthClientRow(db)
  if (!client) return result
  const staleBefore = new Date(Date.now() - MAX_AGE_MS)
  const grants = await db
    .select({ id: cloudflare_oauth_grants.connection_id })
    .from(cloudflare_oauth_grants)
    .where(
      and(
        eq(cloudflare_oauth_grants.status, "active"),
        eq(cloudflare_oauth_grants.client_id, client.client_id),
        lt(cloudflare_oauth_grants.refreshed_at, staleBefore)
      )
    )
  for (const { id } of grants) {
    try {
      await grantAccessToken(db, id, { fetchFn, staleBefore })
      result.refreshed++
    } catch (error) {
      result.failed++
      log.warn(
        { connectionId: id, code: cloudflareFailure(error) },
        "Cloudflare grant could not be renewed"
      )
    }
  }
  return result
}

export function startCloudflareGrantCron(db: Db): void {
  stopCloudflareGrantCron()
  _timer = setInterval(() => {
    refreshCloudflareGrants(db).catch((error: unknown) =>
      log.error(
        { errorType: error instanceof Error ? error.name : "unknown" },
        "Cloudflare grant renewal tick failed"
      )
    )
  }, TICK_MS)
}

export function stopCloudflareGrantCron(): void {
  if (_timer !== null) clearInterval(_timer)
  _timer = null
}
