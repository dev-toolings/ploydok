// SPDX-License-Identifier: AGPL-3.0-only
import { and, desc, eq, inArray, isNull, or, sql, type SQL } from "drizzle-orm"
import { apps, builds, type Db } from "@ploydok/db"
import type { Agent } from "../agent"
import { getSharedAgent } from "../debug/singletons"
import { childLogger } from "../logger"
import { captureRelease } from "./release"
import {
  currentDeployLeaseCondition,
  DeployLeaseLostError,
} from "../worker/app-deploy-lock"
import { currentStaticRelease } from "../worker/handlers/build-static"

const log = childLogger("runtime-build")

export interface RuntimeIdentity {
  id: string
  container_id: string | null
  runtime_mode?: string | null
  swarm_service_name?: string | null
}

/**
 * Condition matching the builds that produced an app's running runtime, or
 * undefined when the app has no runtime. A Swarm build records its service
 * name even when the app has no pinned task or Swarm has replaced it.
 */
export function runningBuildMatch(app: RuntimeIdentity): SQL | undefined {
  if (app.runtime_mode === "swarm" && app.swarm_service_name) {
    return eq(builds.runtime_ref, app.swarm_service_name)
  }
  if (!app.container_id) return undefined
  return or(
    eq(builds.container_id, app.container_id),
    eq(builds.runtime_ref, app.container_id)
  )
}

const runningBuildColumns = {
  id: builds.id,
  image_tag: builds.image_tag,
  build_method: builds.build_method,
  release: builds.release,
}

/** Record the build that is online, under the deploy lease of the caller. */
export async function recordCurrentBuild(
  db: Db,
  appId: string,
  buildId: string
): Promise<void> {
  const updated = await db
    .update(apps)
    .set({ current_build_id: buildId, updated_at: new Date() })
    .where(and(eq(apps.id, appId), currentDeployLeaseCondition()))
    .returning({ id: apps.id })
  if (!updated[0]) {
    throw new DeployLeaseLostError("lease changed before recording the live build")
  }
}

/** Whatever its status: a build cancelled during its last hook is still live. */
async function recordedBuild(db: Db, appId: string) {
  const [build] = await db
    .select(runningBuildColumns)
    .from(apps)
    .innerJoin(builds, eq(builds.id, apps.current_build_id))
    .where(eq(apps.id, appId))
    .limit(1)
  return build ?? null
}

// Infers the live build of apps deployed before it was recorded.
// Scope the inventory to a single reconciliation, request or cleanup pass.
export function createRunningBuildLookup(
  db: Db,
  agent?: Pick<Agent, "listContainers">
) {
  let inventory: ReturnType<Agent["listContainers"]> | undefined
  return async (app: RuntimeIdentity) => {
    const recorded = await recordedBuild(db, app.id)
    if (recorded) return recorded
    const service = app.runtime_mode === "swarm" && app.swarm_service_name
    const candidates = (images?: string[]) =>
      db
        .select(runningBuildColumns)
        .from(builds)
        .where(
          and(
            eq(builds.app_id, app.id),
            inArray(builds.status, ["succeeded", "succeeded_with_warning"]),
            runningBuildMatch(app),
            images ? inArray(builds.image_tag, images) : undefined
          )
        )
        .orderBy(desc(builds.created_at), desc(builds.id))
    const rows = await candidates().limit(service ? 2 : 1)
    if (!service || rows.length < 2) return rows[0] ?? null

    // Swarm reuses the service name on rollback. The newest success can be
    // different from both the serving image and the configured next image.
    inventory ??= (agent ?? getSharedAgent()).listContainers({
      kindFilter: "app",
    })
    const images = new Set<string>()
    for (const task of (await inventory).containers) {
      if (
        task.appId !== app.id ||
        task.status !== "running" ||
        !task.name.startsWith(service + ".") ||
        !task.image
      )
        continue
      images.add(task.image)
    }
    // Swarm can append a resolved digest to a tag. Preserve digest-only refs.
    const tags = new Set(
      [...images].map((image) =>
        image.replace(/(:[^/@]+)@sha256:[a-f0-9]{64}$/, "$1")
      )
    )
    if (tags.size !== 1) return null
    const refs = [...new Set([...images, ...tags])]
    const recent = rows.find(
      (row) => row.image_tag && refs.includes(row.image_tag)
    )
    return recent ?? (await candidates(refs).limit(1))[0] ?? null
  }
}

/**
 * Apps deployed before builds recorded their release: their settings today are
 * the ones they run with, so freeze them on the build that is online. Returns
 * how many apps could not be read and deserve a retry.
 */
export async function recordOnlineReleases(
  db: Db,
  agent?: Pick<Agent, "listContainers">
): Promise<number> {
  const rows = await db
    .select()
    .from(apps)
    .where(
      and(
        isNull(apps.current_build_id),
        inArray(apps.status, ["running", "restarting"])
      )
    )
  const lookup = createRunningBuildLookup(db, agent)
  let failed = 0
  for (const app of rows) {
    try {
      const newest = await newestSuccess(db, app.id)
      if (!newest) continue
      // No build ever recorded the runtime it started: only the newest can run.
      const unreferenced = !newest.runtime_ref && !newest.container_id
      const live = (await lookup(app)) ?? (unreferenced ? newest : null)
      if (!live) {
        // Its tasks are starting or rolling: they name one image soon.
        failed++
        continue
      }
      if (live.build_method === "static") continue
      await db.transaction(async (tx) => {
        // A deployment in progress records its own build.
        const recorded = await tx
          .update(apps)
          .set({ current_build_id: live.id })
          .where(
            and(
              eq(apps.id, app.id),
              isNull(apps.current_build_id),
              sql`NOT EXISTS (
                SELECT 1 FROM app_deploy_leases lease
                WHERE lease.app_id = ${app.id} AND lease.lease_until > now()
              )`
            )
          )
          .returning({ id: apps.id })
        if (!recorded[0]) return
        await tx
          .update(builds)
          .set({ release: captureRelease(app) })
          .where(and(eq(builds.id, live.id), isNull(builds.release)))
      })
    } catch (err) {
      failed++
      log.warn({ err, appId: app.id }, "online release could not be recorded")
    }
  }
  return failed
}

async function newestSuccess(db: Db, appId: string) {
  const [newest] = await db
    .select({
      ...runningBuildColumns,
      runtime_ref: builds.runtime_ref,
      container_id: builds.container_id,
    })
    .from(builds)
    .where(
      and(
        eq(builds.app_id, appId),
        inArray(builds.status, ["succeeded", "succeeded_with_warning"])
      )
    )
    .orderBy(desc(builds.created_at), desc(builds.id))
    .limit(1)
  return newest ?? null
}

/**
 * Status an app returns to when its deployment stops half-way. Queuing a
 * deployment already replaced the previous one with a transitional value, so
 * it is derived from what is still online.
 */
export async function settledAppStatus(
  db: Db,
  app: RuntimeIdentity
): Promise<"running" | "serving" | "failed"> {
  const live =
    (await recordedBuild(db, app.id)) ??
    (
      await db
        .select(runningBuildColumns)
        .from(builds)
        .where(
          and(
            eq(builds.app_id, app.id),
            inArray(builds.status, ["succeeded", "succeeded_with_warning"])
          )
        )
        .orderBy(desc(builds.created_at), desc(builds.id))
        .limit(1)
    )[0]
  if (live?.build_method === "static" && (await currentStaticRelease(app.id)))
    return "serving"
  return app.container_id || app.swarm_service_name ? "running" : "failed"
}
