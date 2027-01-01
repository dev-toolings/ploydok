// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from "bun:test"
import { eq, inArray } from "drizzle-orm"
import { nanoid } from "nanoid"
import { apps, builds, projects, users } from "@ploydok/db"
import { makeTestDb, TEST_PG_URL } from "../helpers/db-helpers"
import { recordOnlineReleases } from "../../src/services/runtime-build"

test.skipIf(!TEST_PG_URL)(
  "the settings of an app already online are recorded on the build that runs",
  async () => {
    const { db } = await makeTestDb()
    const tag = nanoid(8).toLowerCase().replace(/[^a-z0-9]/g, "x")
    const owner = `user-${tag}`
    const now = new Date()
    const id = (name: string) => `${name}-${tag}`
    await db.insert(users).values({ id: owner, email: `${tag}@example.test`, display_name: tag, created_at: now, updated_at: now })
    await db.insert(projects).values({ id: owner, name: tag, slug: tag, owner_id: owner, created_at: now })
    try {
      const app = (name: string, extra: object) => ({
        id: id(name), project_id: owner, name, slug: id(name), status: "running" as const,
        runtime_mode: "swarm" as const, runtime_port: 8080, swarm_service_name: `svc-${id(name)}`,
        ...extra,
      })
      await db.insert(apps).values([
        app("rolled", {}), app("stack", {}), app("off", { status: "stopped" }),
      ])
      const build = (name: string, appName: string, day: number, extra: object) => ({
        id: id(name), app_id: id(appName), status: "succeeded" as const,
        created_at: new Date(Date.UTC(2026, 0, day)), ...extra,
      })
      const ref = { runtime_ref: `svc-${id("rolled")}` }
      await db.insert(builds).values([
        build("old", "rolled", 1, { ...ref, image_tag: "app:old" }),
        build("new", "rolled", 2, { ...ref, image_tag: "app:new" }),
        build("compose", "stack", 1, { build_method: "compose" }),
        build("stopped", "off", 1, {}),
      ])
      // The app was rolled back: its tasks run the older image.
      const agent = {
        listContainers: async () => ({
          containers: [{
            appId: id("rolled"), status: "running", image: "app:old",
            name: `svc-${id("rolled")}.1.x`,
          }],
        }),
      } as unknown as Parameters<typeof recordOnlineReleases>[1]
      const starting = { listContainers: async () => ({ containers: [] }) } as unknown as typeof agent
      // Other files leave apps in this database: compare, do not count.
      const inconclusive = await recordOnlineReleases(db, starting)
      expect(inconclusive - (await recordOnlineReleases(db, agent))).toBe(1)
      // A port saved later must survive the next start of the API.
      await db.update(apps).set({ runtime_port: 9999 }).where(eq(apps.project_id, owner))
      await recordOnlineReleases(db, agent)

      const rows = await db
        .select({ id: builds.id, release: builds.release })
        .from(builds)
        .where(inArray(builds.app_id, [id("rolled"), id("stack"), id("off")]))
      const ports = Object.fromEntries(
        rows.map((row) => [row.id.replace(`-${tag}`, ""), row.release?.runtimePort ?? null])
      )
      expect(ports).toEqual({ old: 8080, new: null, compose: 8080, stopped: null })
    } finally {
      await db.delete(users).where(eq(users.id, owner))
    }
  }
)
