// SPDX-License-Identifier: AGPL-3.0-only
import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import { eq, inArray } from "drizzle-orm"
import { nanoid } from "nanoid"
import { apps, builds, projects, users } from "@ploydok/db"
import type { Db } from "@ploydok/db"
import { makeTestDb, TEST_PG_URL } from "../../helpers/db-helpers"
import { withRoutingDeployLease } from "../../../src/worker/app-deploy-lock"
import { runRegistryGc } from "../../../src/worker/handlers/gc-registry"

describe.skipIf(!TEST_PG_URL)("registry cleanup during a rollback (Postgres)", () => {
  let db: Db
  let cleanup: () => Promise<void>
  const id = `gc-${nanoid(8)}`
  // "prev" ran before "new": it is what a rollback puts back online.
  const tags = ["old", "mid", "prev", "new"]

  beforeAll(async () => {
    ;({ db, cleanup } = await makeTestDb())
    const now = new Date()
    await db.insert(users).values({
      id, email: `${id}@example.test`, display_name: "GC Test", created_at: now, updated_at: now,
    })
    await db.insert(projects).values({ id, owner_id: id, name: id, slug: id, created_at: now })
    await db.insert(apps).values({
      id, project_id: id, name: id, slug: id, created_at: now, updated_at: now,
    })
    for (const [index, tag] of tags.entries()) {
      await db.insert(builds).values({
        id: `${id}-${tag}`, app_id: id, status: "succeeded",
        image_tag: `registry:5000/app:${tag}`, created_at: new Date(index * 1000),
      })
    }
    await db.update(apps).set({ current_build_id: `${id}-new` }).where(eq(apps.id, id))
  })

  afterAll(async () => {
    await db.delete(projects).where(eq(projects.id, id))
    await db.delete(users).where(eq(users.id, id))
    await cleanup()
  })

  const collect = (hooks: {
    onManifest?: () => Promise<void>
    onDelete?: (digest: string) => Promise<void>
  }, keepPerRepo = 0) =>
    runRegistryGc({
      db,
      appFilter: id,
      keepPerRepo,
      skipBlobReclaim: true,
      agent: { listContainers: async () => ({ containers: [] }) },
      registryClient: {
        listTags: async () => tags,
        getManifest: async (_repo, tag) => {
          await hooks.onManifest?.()
          return { digest: tag }
        },
        deleteDigest: async (_repo, digest) => hooks.onDelete?.(digest),
        diskUsagePct: async () => 0,
        garbageCollect: async () => ({ status: "succeeded" as const, freedBytes: 0, output: "" }),
      },
    })

  it("keeps the image of a rollback that started while manifests were read", async () => {
    const deleted: string[] = []
    let finish!: () => void
    const finished = new Promise<void>((resolve) => { finish = resolve })
    let rollback: Promise<unknown> | undefined
    await collect({
      onManifest: async () => {
        if (rollback) return
        await new Promise<void>((started) => {
          rollback = withRoutingDeployLease(db, id, `${id}-old`, async () => {
            started()
            await finished
          })
        })
      },
      onDelete: async (digest) => { deleted.push(digest) },
    })
    finish()
    await rollback
    expect(deleted).toEqual(["mid"])
  })

  it("makes a rollback wait until the deletions are over", async () => {
    const events: string[] = []
    let rollback: Promise<unknown> | undefined
    await collect({
      onDelete: async (digest) => {
        rollback ??= withRoutingDeployLease(db, id, `${id}-old`, async () => {
          events.push("rollback")
        })
        await new Promise((resolve) => setTimeout(resolve, 50))
        events.push(digest)
      },
    })
    await rollback
    expect(events).toEqual(["mid", "old", "rollback"])
  })

  it("keeps the version a rollback needs when failed deployments are newer", async () => {
    const failed = ["bad-1", "bad-2", "bad-3"]
    for (const [index, tag] of failed.entries()) {
      await db.insert(builds).values({
        id: `${id}-${tag}`, app_id: id, status: "failed",
        image_tag: `registry:5000/app:${tag}`, created_at: new Date((index + 10) * 1000),
      })
    }
    tags.push(...failed)
    const deleted: string[] = []
    try {
      await collect({ onDelete: async (digest) => { deleted.push(digest) } }, 3)
    } finally {
      tags.splice(-failed.length)
      await db.delete(builds).where(inArray(builds.id, failed.map((tag) => `${id}-${tag}`)))
    }
    expect(deleted).toEqual(["mid", "old"])
  })
})
