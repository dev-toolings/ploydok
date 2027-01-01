// SPDX-License-Identifier: AGPL-3.0-only
import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import { eq } from "drizzle-orm"
import { nanoid } from "nanoid"
import { ContainerSnapshot } from "@ploydok/agent-proto"
import { app_deploy_leases, apps, builds, projects, users } from "@ploydok/db"
import type { Db } from "@ploydok/db"
import { imageRepoForApp } from "../../src/services/runtime-containers"
import { makeTestDb, TEST_PG_URL } from "../helpers/db-helpers"
import { recordCurrentBuild } from "../../src/services/runtime-build"
import { runRegistryGc } from "../../src/worker/handlers/gc-registry"
import { reapStuckBuilds } from "../../src/worker/jobs/reap-stuck-builds"
import { fetchRunningAppsForCaddy } from "../../src/caddy/reconciler"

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

  describe("in-place Swarm updates", () => {
    const id = `${appId}-rollback`
    const name = `${service}-rollback`
    const image = (tag: string) => `registry:5000/${imageRepoForApp(id)}:${tag}`
    const task = (tag: string, status = "running") =>
      ContainerSnapshot.fromPartial({
        appId: id,
        kind: "app",
        name: `${name}.1.${tag}`,
        status,
        image: image(tag),
      })
    const agent = (...containers: ContainerSnapshot[]) => ({
      listContainers: async () => ({ containers }),
    })

    beforeAll(async () => {
      await db.insert(apps).values({
        id,
        project_id: projectId,
        name,
        slug: id,
        status: "running",
        domain: `${id}.demo.localhost`,
        runtime_mode: "swarm",
        swarm_service_name: name,
        created_at: new Date(),
        updated_at: new Date(),
      })
      for (const [index, tag] of ["old", "a", "b", "c"].entries()) {
        await db.insert(builds).values({
          id: `${id}-${tag}`,
          app_id: id,
          status: tag === "c" ? "failed" : "succeeded",
          runtime_ref: name,
          image_tag: image(tag),
          created_at: new Date(Date.now() - (4 - index) * 1000),
        })
      }
    })

    it.each(["b", "a", "old"])(
      "uses the serving image %s, including after rollback",
      async (tag) => {
        const live = task(tag)
        live.image += `@sha256:${"f".repeat(64)}`
        const rows = await fetchRunningAppsForCaddy(
          db,
          agent(
            task("c", "unhealthy"),
            task("b", "stopped"),
            { ...task("b"), appId: "another-app" },
            live,
            task(tag)
          )
        )
        expect(rows.find((app) => app.id === id)?.current_build_id).toBe(
          `${id}-${tag}`
        )
      }
    )

    it("does not attribute a route to an unknown or mixed revision", async () => {
      for (const source of [
        agent(),
        agent(task("a"), task("b")),
        agent(task("c")),
      ]) {
        const rows = await fetchRunningAppsForCaddy(db, source)
        expect(rows.find((app) => app.id === id)?.current_build_id).toBeNull()
      }
    })

    it("retains both the restored image and latest success during cleanup", async () => {
      const deleted: string[] = []
      const options = {
        db,
        appFilter: id,
        keepPerRepo: 0,
        skipBlobReclaim: true,
        registryClient: {
          listTags: async () => ["old", "a", "b", "c"],
          getManifest: async (_repo: string, tag: string) => ({
            digest: `sha256:${tag}`,
          }),
          deleteDigest: async (_repo: string, digest: string) => {
            deleted.push(digest)
          },
          diskUsagePct: async () => 0,
          garbageCollect: async () => ({ status: "succeeded" as const, freedBytes: 0, output: "" }),
        },
      }
      await runRegistryGc({ ...options, agent: agent(task("a")) })
      expect(deleted.sort()).toEqual(["sha256:c", "sha256:old"])
      deleted.length = 0
      await runRegistryGc({ ...options, agent: agent() })
      expect(deleted).toEqual([])
    })

    it("trusts the recorded build over the images, whatever its status", async () => {
      const release = { runtimePort: 4321 } as never
      await db.update(apps).set({ runtime_port: 9999 }).where(eq(apps.id, id))
      try {
        for (const status of ["succeeded", "cancelled"] as const) {
          await db
            .update(builds)
            .set({ status, release })
            .where(eq(builds.id, `${id}-a`))
          await recordCurrentBuild(db, id, `${id}-a`)
          const rows = await fetchRunningAppsForCaddy(db, agent(task("b")))
          expect(rows.find((app) => app.id === id)).toMatchObject({
            current_build_id: `${id}-a`,
            runtime_port: 4321,
          })
        }
      } finally {
        await db
          .update(builds)
          .set({ status: "succeeded", release: null })
          .where(eq(builds.id, `${id}-a`))
        await db
          .update(apps)
          .set({ current_build_id: null })
          .where(eq(apps.id, id))
      }
    })

    it("reaps a long build only once its deploy lease is gone", async () => {
      const long = `${id}-long`
      await db.insert(builds).values({
        id: long,
        app_id: id,
        status: "running",
        started_at: new Date(Date.now() - 60 * 60_000),
      })
      await db.insert(app_deploy_leases).values({
        app_id: id,
        build_id: long,
        lease_token: "live",
        heartbeat_at: new Date(),
        lease_until: new Date(Date.now() + 60_000),
      })
      expect((await reapStuckBuilds(db)).reaped).not.toContain(long)
      await db
        .update(app_deploy_leases)
        .set({ lease_until: new Date(0) })
        .where(eq(app_deploy_leases.app_id, id))
      expect((await reapStuckBuilds(db)).reaped).toContain(long)
    })
  })
})
