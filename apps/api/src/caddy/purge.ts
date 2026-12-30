// SPDX-License-Identifier: AGPL-3.0-only
import { eq } from "drizzle-orm"
import { domains } from "@ploydok/db"
import type { Db } from "@ploydok/db"
import { purgeCloudflareForApp } from "../cloudflare/purge"
import { childLogger } from "../logger"
import type { CaddyClient } from "./client"

const log = childLogger("cache-purge")

/**
 * A new version is online: drop what Caddy and Cloudflare kept of the previous
 * one. A failure never undoes the deployment, old answers end with their TTL.
 */
export async function purgeAppCaches(
  db: Db,
  appId: string,
  caddy: Pick<CaddyClient, "purgeCache">
): Promise<void> {
  try {
    const aliases = await db
      .select({ id: domains.id })
      .from(domains)
      .where(eq(domains.app_id, appId))
    await caddy.purgeCache([
      appId,
      ...aliases.map(({ id }) => `domain-${id}`),
    ])
  } catch (err) {
    log.warn({ err, appId }, "caddy cache purge failed")
  }
  await purgeCloudflareForApp(db, appId)
}
