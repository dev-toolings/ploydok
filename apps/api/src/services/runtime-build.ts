// SPDX-License-Identifier: AGPL-3.0-only
import { and, desc, eq, inArray, or, type SQL } from "drizzle-orm"
import { builds, type Db } from "@ploydok/db"
import type { Agent } from "../agent"
import { getSharedAgent } from "../debug/singletons"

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

// Scope the inventory to a single reconciliation, request or cleanup pass.
export function createRunningBuildLookup(
  db: Db,
  agent?: Pick<Agent, "listContainers">
) {
  let inventory: ReturnType<Agent["listContainers"]> | undefined
  return async (app: RuntimeIdentity) => {
    const service = app.runtime_mode === "swarm" && app.swarm_service_name
    const candidates = (images?: string[]) =>
      db
        .select({ id: builds.id, image_tag: builds.image_tag })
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
