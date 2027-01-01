// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq, inArray, ne } from "drizzle-orm"
import { apps, databases, preview_deployments, services } from "@ploydok/db"
import type { Db } from "@ploydok/db"
import { isNotFound, toAgentError } from "../agent"
import { removeDatabasePublicProxy } from "../databases/spawner"
import { getSharedAgent } from "../debug/singletons"
import {
  removeAppRuntime,
  purgeAppStorage,
  failedDeleteSteps,
} from "../worker/handlers/delete-app"
import { removePreviewRuntime } from "../worker/handlers/preview-teardown"
import { removeServiceRuntime } from "./marketplace-orchestrator"

// The caller holds the workspace and workload locks. Use the same teardown
// primitives as individual deletes, with no detached jobs racing the FK cascade.
// Nothing here erases user data: the returned purge does, and the caller runs it
// once every other step succeeded, because a rollback cannot bring volumes back.
export async function removeOrganizationRuntime(
  db: Db,
  projectId: string,
  userId: string
): Promise<() => Promise<void>> {
  const agent = getSharedAgent()
  const purgeApps: Array<{ id: string; slug: string }> = []
  const eraseServices: Array<() => Promise<void>> = []
  const appIds = db
    .select({ id: apps.id })
    .from(apps)
    .where(eq(apps.project_id, projectId))
  const previews = await db
    .select({
      appId: preview_deployments.app_id,
      pr: preview_deployments.pr_number,
      container: preview_deployments.container_id,
    })
    .from(preview_deployments)
    .where(
      and(
        inArray(preview_deployments.app_id, appIds),
        ne(preview_deployments.status, "torn_down")
      )
    )
  for (const preview of previews) {
    await removePreviewRuntime(preview.appId, preview.pr, preview.container)
  }
  const projectApps = await db
    .select({ id: apps.id, slug: apps.slug })
    .from(apps)
    .where(eq(apps.project_id, projectId))
  for (const app of projectApps) {
    const result = await removeAppRuntime(db, { appId: app.id }, true)
    const failed = failedDeleteSteps(result)
    if (failed.length)
      throw new Error(`Application cleanup incomplete: ${failed.join(", ")}`)
    purgeApps.push(app)
  }
  const serviceIds = await db
    .select({ id: services.id })
    .from(services)
    .where(eq(services.project_id, projectId))
  for (const { id } of serviceIds) {
    eraseServices.push(await removeServiceRuntime({ db, agent }, userId, id))
  }
  const managed = await db
    .select({
      id: databases.id,
      container_id: databases.container_id,
      public_enabled: databases.public_enabled,
      exposure_mode: databases.exposure_mode,
    })
    .from(databases)
    .where(
      and(
        eq(databases.project_id, projectId),
        eq(databases.management_mode, "managed")
      )
    )
  for (const row of managed) {
    await removeDatabasePublicProxy(row)
    if (!row.container_id) continue
    const containerId = row.container_id
    try {
      await agent.containerStop({ containerId, timeoutSeconds: 10 })
    } catch (error) {
      if (isNotFound(toAgentError(error))) continue
      // Docker can reject stop for an already stopped container. A normal
      // (non-forced) remove below must still succeed or the deletion fails.
    }
    try {
      // As for DELETE /databases/:id, never recursively erase host bind mounts.
      await agent.containerRemove({
        containerId,
        force: false,
        removeVolumes: false,
      })
    } catch (error) {
      if (!isNotFound(toAgentError(error))) throw error
    }
  }

  return async () => {
    for (const erase of eraseServices) await erase()
    // The rows are gone by now: the slug names the Compose volume directory.
    for (const app of purgeApps) {
      const failed = Object.entries(await purgeAppStorage(app))
        .filter(([, step]) => !step.ok)
        .map(([name]) => name)
      if (failed.length)
        throw new Error(`Application storage purge incomplete: ${failed.join(", ")}`)
    }
  }
}
