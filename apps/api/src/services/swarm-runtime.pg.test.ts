// SPDX-License-Identifier: AGPL-3.0-only
import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import { eq } from "drizzle-orm"
import { nanoid } from "nanoid"
import { apps, projects, users, type Db } from "@ploydok/db"
import { syncLiveAppRuntime } from "../routes/monitoring"
import { makeTestDb, TEST_PG_URL } from "../test/db-helpers"
import { fetchRuntimeRecoveryCandidates } from "./app-runtime-reconciler"

describe.skipIf(!TEST_PG_URL)("Swarm runtime ownership (Postgres)", () => {
  let db: Db
  let cleanup: () => Promise<void>
  const project = nanoid()
  const docker = nanoid()
  const swarm = nanoid()
  const stopped = nanoid()

  beforeAll(async () => {
    ;({ db, cleanup } = await makeTestDb())
    const now = new Date()
    await db.insert(users).values({
      id: project,
      email: `${project}@example.test`,
      display_name: "Runtime test",
      created_at: now,
      updated_at: now,
    })
    await db.insert(projects).values({
      id: project,
      owner_id: project,
      name: "Runtime test",
      slug: project,
      created_at: now,
    })
    for (const id of [docker, swarm, stopped]) {
      await db.insert(apps).values({
        id,
        project_id: project,
        name: id,
        slug: id,
        runtime_mode: id === docker ? "docker" : "swarm",
        swarm_service_name: id === docker ? null : `svc-${id}`,
        status: id === stopped ? "stopped" : "running",
        restart_policy: "always",
        created_at: now,
        updated_at: now,
      })
    }
  })

  afterAll(async () => {
    await db.delete(users).where(eq(users.id, project))
    await cleanup()
  })

  it("only sends Docker apps to standalone recovery on boot and auto-heal", async () => {
    const ids = (await fetchRuntimeRecoveryCandidates(db)).map((row) => row.id)
    expect(ids).toContain(docker)
    expect(ids).not.toContain(swarm)
  })

  it("syncs Docker without pinning a rotating Swarm task or undoing a stop", async () => {
    for (const id of [docker, swarm, stopped]) {
      await syncLiveAppRuntime(db, {
        app_id: id,
        kind: "app",
        id: `container-${id}`,
        name: `task-${id}`,
        status: "running",
      })
    }
    const rows = await db
      .select({ id: apps.id, status: apps.status, pin: apps.container_id })
      .from(apps)
      .where(eq(apps.project_id, project))
    expect(rows).toContainEqual({
      id: docker,
      status: "running",
      pin: `task-${docker}`,
    })
    expect(rows).toContainEqual({ id: swarm, status: "running", pin: null })
    expect(rows).toContainEqual({ id: stopped, status: "stopped", pin: null })
  })
})
