// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq, inArray } from "drizzle-orm"
import { apps, type Db } from "@ploydok/db"
import { LifecycleError, restartRelease } from "../worker/app-lifecycle.js"
import { childLogger } from "../logger.js"
import { recordOnlineReleases } from "./runtime-build.js"

const log = childLogger("swarm-migration")

/**
 * Record what apps of older versions run, before a setting saved for later can
 * be mistaken for a live one. Then move apps of the removed standalone Docker runtime to Swarm. Restarting one
 * applies its release as a service, then removes the old container once the
 * route points to the service.
 */
export async function migrateDockerAppsToSwarmOnBoot(db: Db): Promise<{
  attempted: number
  migrated: number
  skipped: number
  failed: number
}> {
  const unrecorded = await recordOnlineReleases(db)
  const rows = await db
    .select({ id: apps.id })
    .from(apps)
    .where(
      and(
        eq(apps.runtime_mode, "docker"),
        inArray(apps.status, ["running", "restarting"])
      )
    )

  const result = { attempted: rows.length, migrated: 0, skipped: 0, failed: unrecorded }
  for (const app of rows) {
    try {
      await restartRelease(db, app.id)
      result.migrated++
    } catch (err) {
      // Nothing to apply until the next deployment: a retry cannot help.
      if (err instanceof LifecycleError && err.code !== "APP_BUSY") {
        result.skipped++
        continue
      }
      result.failed++
      log.warn({ err, appId: app.id }, "docker to swarm migration failed")
    }
  }
  return result
}
