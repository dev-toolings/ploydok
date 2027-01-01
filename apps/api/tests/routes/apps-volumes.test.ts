// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test"
import { Hono } from "hono"
import { nanoid } from "nanoid"
import { eq, sql } from "drizzle-orm"
import { app_deploy_leases, apps, builds, memberships, passkeys, projects, users } from "@ploydok/db"
import type { Db } from "@ploydok/db"
import { listAppVolumes } from "@ploydok/db/queries"
import { createAppsVolumesRouter } from "../../src/routes/apps-volumes"
import { makeTestDb as makePgTestDb, TEST_PG_URL } from "../helpers/db-helpers"
import type { AuthUser } from "../../src/auth/middleware"
import * as singletonsMod from "../../src/debug/singletons"

const skip = !TEST_PG_URL
if (skip) {
  console.log("[apps-volumes.test] PLOYDOK_TEST_PG_URL not set — skipping")
}

async function makeTestDb() {
  const { db } = await makePgTestDb()
  return db
}

type TestDb = Db

async function createTestUser(db: TestDb) {
  const id = nanoid()
  const now = new Date()
  await db.insert(users).values({
    id,
    email: `user-${id}@test.com`,
    display_name: "Test User",
    created_at: now,
    updated_at: now,
    recovery_token_hash: null,
    recovery_expires_at: null,
  })
  for (let index = 0; index < 2; index++) {
    await db.insert(passkeys).values({
      id: nanoid(),
      user_id: id,
      credential_id: `cred-${id}-${index}`,
      public_key: Buffer.from("test-public-key"),
      counter: 0,
      transports: "[]",
      device_name: "Test passkey",
      created_at: now,
      last_used_at: now,
    })
  }
  return { id, email: `user-${id}@test.com` }
}

async function createTestProject(db: TestDb, ownerId: string) {
  const id = nanoid()
  const now = new Date()
  await db.insert(projects).values({
    id,
    owner_id: ownerId,
    name: `Project ${id}`,
    slug: `proj-${id}`,
    created_at: now,
  })
  await db.insert(memberships).values({
    id: nanoid(),
    org_id: id,
    user_id: ownerId,
    role: "owner",
    invited_by: null,
    invited_at: now,
    accepted_at: now,
  })
  return { id }
}

async function createTestApp(db: TestDb, opts: { projectId: string; name?: string }) {
  const id = nanoid()
  const now = new Date()
  const name = opts.name ?? `App ${id}`
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 32)

  await db.insert(apps).values({
    id,
    project_id: opts.projectId,
    name,
    slug,
    status: "created",
    created_at: now,
    updated_at: now,
    git_provider: "github",
    repo_full_name: "owner/repo",
    branch: "main",
    restart_policy: "unless-stopped",
    domain: `${slug}.demo.ploydok.local`,
    build_method: "auto",
    healthcheck_path: "/",
    healthcheck_port: null,
    healthcheck_interval_s: 5,
    healthcheck_timeout_s: 3,
    healthcheck_retries: 6,
    healthcheck_start_period_s: 0,
  })

  return { id }
}

function fakeUser(id: string, email: string): AuthUser {
  return { id, email, display_name: "Test User", session_id: "sess-test" }
}

function buildTestApp(db: TestDb, authedUser: AuthUser): Hono {
  const honoApp = new Hono()
  honoApp.use("*", async (c, next) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(c as any).set("user", authedUser)
    return next()
  })
  honoApp.route("/apps", createAppsVolumesRouter(db))
  return honoApp
}

describe.skipIf(skip)("apps volumes routes", () => {
  let db: TestDb
  let userId: string
  let userEmail: string
  let projectId: string
  let appId: string
  const appPurge = mock(async (_req: unknown) => ({}))

  afterEach(() => {
    mock.restore()
  })

  beforeEach(async () => {
    appPurge.mockClear()
    spyOn(singletonsMod, "getSharedAgent").mockReturnValue({ appPurge } as any)
    db = await makeTestDb()
    const user = await createTestUser(db)
    userId = user.id
    userEmail = user.email
    const project = await createTestProject(db, userId)
    projectId = project.id
    ;({ id: appId } = await createTestApp(db, { projectId }))
  })

  it("creates, lists, updates and deletes an app volume with the expected host path convention", async () => {
    const app = buildTestApp(db, fakeUser(userId, userEmail))

    const createRes = await app.request(`/apps/${appId}/volumes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "data",
        mountPath: "/data",
        sizeLimitBytes: 1024,
      }),
    })

    expect(createRes.status).toBe(201)
    const created = (await createRes.json()) as {
      volume: { id: string; hostPath: string; mountPath: string; name: string }
    }
    expect(created.volume.name).toBe("data")
    expect(created.volume.mountPath).toBe("/data")
    expect(created.volume.hostPath).toBe(
      `/var/lib/ploydok/app-volumes/${appId}/${created.volume.id}`
    )

    const listRes = await app.request(`/apps/${appId}/volumes`)
    expect(listRes.status).toBe(200)
    const listed = (await listRes.json()) as {
      volumes: Array<{ id: string; hostPath: string }>
    }
    expect(listed.volumes).toHaveLength(1)
    expect(listed.volumes[0]?.hostPath).toBe(created.volume.hostPath)

    const patchRes = await app.request(
      `/apps/${appId}/volumes/${created.volume.id}`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          mountPath: "/var/lib/data",
          sizeLimitBytes: 2048,
        }),
      }
    )

    expect(patchRes.status).toBe(200)
    const patched = (await patchRes.json()) as {
      volume: { mountPath: string; sizeLimitBytes: number | null }
    }
    expect(patched.volume.mountPath).toBe("/var/lib/data")
    expect(patched.volume.sizeLimitBytes).toBe(2048)

    const deleteRes = await app.request(
      `/apps/${appId}/volumes/${created.volume.id}`,
      { method: "DELETE" }
    )
    expect(deleteRes.status).toBe(200)
    expect(await deleteRes.json()).toEqual({ ok: true })
    // The API container does not mount the volumes: only the agent erases them.
    expect(appPurge.mock.calls).toEqual([[{ appId, volumeId: created.volume.id, composeDirectory: "" }]])
  })

  it("keeps deployments out while a volume is erased, and waits for a running one", async () => {
    const app = buildTestApp(db, fakeUser(userId, userEmail))
    const createRes = await app.request(`/apps/${appId}/volumes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "data", mountPath: "/data" }),
    })
    const { volume } = (await createRes.json()) as { volume: { id: string } }
    const remove = () =>
      app.request(`/apps/${appId}/volumes/${volume.id}`, { method: "DELETE" })

    const buildId = nanoid()
    await db.insert(builds).values({ id: buildId, app_id: appId, status: "running", created_at: new Date() })
    await db.insert(app_deploy_leases).values({
      app_id: appId, build_id: buildId, lease_token: nanoid(),
      lease_until: new Date(Date.now() + 60_000), heartbeat_at: new Date(),
    })
    expect((await remove()).status).toBe(409)
    expect(appPurge).not.toHaveBeenCalled()
    await db.delete(app_deploy_leases).where(eq(app_deploy_leases.app_id, appId))

    // A new deployment reads the app row first, then the volumes to mount.
    let deployment: Promise<unknown> = Promise.resolve()
    let entered = false
    let enteredDuringPurge = true
    let mounted: unknown[] = ["never read"]
    appPurge.mockImplementationOnce(async () => {
      deployment = db.transaction(async (tx) => {
        await tx.execute(sql`SELECT status FROM apps WHERE id = ${appId} FOR KEY SHARE`)
        entered = true
        mounted = await listAppVolumes(tx as unknown as Db, appId)
      })
      await Bun.sleep(300)
      enteredDuringPurge = entered
      return {}
    })
    expect((await remove()).status).toBe(200)
    await deployment
    expect(enteredDuringPurge).toBe(false)
    // It finds no volume to mount: the row went in the same transaction.
    expect(mounted).toEqual([])
  })

  it("keeps a volume listed until its files are erased", async () => {
    const app = buildTestApp(db, fakeUser(userId, userEmail))
    const createRes = await app.request(`/apps/${appId}/volumes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "data", mountPath: "/data" }),
    })
    const { volume } = (await createRes.json()) as { volume: { id: string } }
    const remove = () =>
      app.request(`/apps/${appId}/volumes/${volume.id}`, { method: "DELETE" })
    const listed = async () =>
      ((await (await app.request(`/apps/${appId}/volumes`)).json()) as { volumes: unknown[] }).volumes

    appPurge.mockRejectedValueOnce(new Error("agent unreachable"))
    const refused = await remove()
    expect(refused.status).toBe(502)
    expect(await refused.json()).toEqual({
      error: { code: "VOLUME_PURGE_FAILED", message: "agent unreachable" },
    })
    expect(await listed()).toHaveLength(1)

    expect((await remove()).status).toBe(200)
    expect(await listed()).toHaveLength(0)
  })

  it("rejects deletion when the app is still live", async () => {
    const app = buildTestApp(db, fakeUser(userId, userEmail))

    const createRes = await app.request(`/apps/${appId}/volumes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "cache",
        mountPath: "/cache",
      }),
    })
    const created = (await createRes.json()) as { volume: { id: string } }

    await db
      .update(apps)
      .set({
        status: "running",
        container_id: "ploydok-app-demo-blue",
        updated_at: new Date(),
      })
      .where(eq(apps.id, appId))

    const deleteRes = await app.request(
      `/apps/${appId}/volumes/${created.volume.id}`,
      { method: "DELETE" }
    )

    expect(deleteRes.status).toBe(409)
    const body = (await deleteRes.json()) as {
      error: { code: string; message: string }
    }
    expect(body.error.code).toBe("INVALID_STATE")
    expect(body.error.message).toContain("Stop the app")
  })
})
