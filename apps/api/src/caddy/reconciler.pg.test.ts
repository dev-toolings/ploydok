// SPDX-License-Identifier: AGPL-3.0-only
import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import { eq } from "drizzle-orm"
import { nanoid } from "nanoid"
import { apps, builds, projects, users } from "@ploydok/db"
import type { Db } from "@ploydok/db"
import { makeTestDb, TEST_PG_URL } from "../test/db-helpers"
import { fetchRunningAppsForCaddy } from "./reconciler"

const skip = !TEST_PG_URL
if (skip) console.log("[reconciler.pg] PLOYDOK_TEST_PG_URL not set — skipping")

describe.skipIf(skip)("fetchRunningAppsForCaddy (Postgres)", () => {
  let db: Db
  let cleanup: () => Promise<void>
  const suffix = nanoid(8).toLowerCase()
  const userId = `reconcile-user-${suffix}`
  const projectId = `reconcile-project-${suffix}`
  const appId = `reconcile-app-${suffix}`
  const buildId = `reconcile-build-${suffix}`
  const service = `ploydok-app-swarm-${suffix}`

  beforeAll(async () => {
    ;({ db, cleanup } = await makeTestDb())
    const now = new Date()
    await db.insert(users).values({
      id: userId,
      email: `${userId}@example.test`,
      display_name: "Reconcile Test",
      created_at: now,
      updated_at: now,
    })
    await db.insert(projects).values({
      id: projectId,
      owner_id: userId,
      name: "Reconcile Test",
      slug: projectId,
      created_at: now,
    })
    await db.insert(apps).values({
      id: appId,
      project_id: projectId,
      name: "Reconcile Test",
      slug: appId,
      status: "running",
      domain: `${appId}.demo.localhost`,
      runtime_mode: "swarm",
      swarm_service_name: service,
      created_at: now,
      updated_at: now,
    })
    await db.insert(builds).values({
      id: buildId,
      app_id: appId,
      status: "succeeded",
      runtime_ref: service,
      created_at: new Date(now.getTime() - 1000),
    })
    await db.insert(builds).values({
      id: `${buildId}-other`,
      app_id: appId,
      status: "succeeded",
      runtime_ref: `${service}-other`,
      created_at: now,
    })
  })

  afterAll(async () => {
    await db
      .delete(users)
      .where(eq(users.id, userId))
      .catch(() => undefined)
    await cleanup()
  })

  it.each([null, `${service}.1.replacedtask`])(
    "matches the Swarm service over a newer unrelated build with task %s",
    async (container_id) => {
      await db.update(apps).set({ container_id }).where(eq(apps.id, appId))
      const rows = await fetchRunningAppsForCaddy(db)
      const row = rows.find((candidate) => candidate.id === appId)
      expect(row?.current_build_id).toBe(buildId)
    }
  )
})
