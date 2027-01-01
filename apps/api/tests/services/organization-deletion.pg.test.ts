// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test"
import { eq, inArray } from "drizzle-orm"
import { Hono } from "hono"
import {
  apps,
  backup_codes,
  projects,
  databases,
  services,
  env_vars,
  users,
  memberships,
  domains,
  preview_deployments,
  cloudflare_connections,
  cloudflare_tunnels,
  application_projects,
  type Db,
} from "@ploydok/db"
import { makeTestDb, TEST_PG_URL } from "../helpers/db-helpers"

const events: string[] = []
let failRemove = false
let failPurge = false
const purgedSlugs: string[] = []
let failDatabasePurge = false

// Exercise the real transaction, role check, inventory and cleanup sequence.
// Never contact a real agent, registry, queue or cloud provider from this test.
mock.module("../../src/worker/queues", () => ({ serviceInstallQueue: {} }))
mock.module("../../src/debug/singletons", () => ({
  getSharedAgent: () => ({
    ingressStatus: async () => ({
      overlayInventoryComplete: true,
      projectOverlays: [],
    }),
    containerStop: async ({ containerId }: { containerId: string }) =>
      events.push("stop:" + containerId),
    containerRemove: async ({ containerId }: { containerId: string }) => {
      if (failRemove) throw new Error("offline")
      events.push("remove:" + containerId)
    },
    servicePurge: async (request: {
      serviceId: string
      databaseId: string
      volumeRoot: string
      images: string[]
    }) => {
      if (!request.databaseId) return events.push("erase:" + request.serviceId)
      if (failDatabasePurge) throw new Error("offline")
      return events.push(
        [
          "erase-db",
          request.databaseId,
          request.volumeRoot,
          ...request.images,
        ].join(" ")
      )
    },
  }),
  getSharedCaddy: () => ({
    removeRoute: async (id: string) => events.push("route:" + id),
  }),
}))
mock.module("../../src/worker/handlers/delete-app", () => ({
  removeAppRuntime: async (_db: Db, { appId }: { appId: string }) =>
    events.push("app:" + appId),
  purgeAppStorage: async (app: { id: string; slug: string }) => {
    events.push("purge:" + app.id)
    purgedSlugs.push(app.slug)
    return { staticArtifacts: { ok: true }, appVolumes: { ok: !failPurge } }
  },
  failedDeleteSteps: () => [],
}))
mock.module("../../src/worker/handlers/preview-teardown", () => ({
  removePreviewRuntime: async (id: string) => events.push("preview:" + id),
}))

const { deleteOrganizationForUser, deletionPreviewForOwner } =
  await import("../../src/services/organizations")

describe.skipIf(!TEST_PG_URL)("workspace removal on PostgreSQL", () => {
  let db: Db, cleanup: () => Promise<void>
  let id: string, other: string, owner: string, member: string
  const allowed = async () => true
  beforeEach(async () => {
    ;({ db, cleanup } = await makeTestDb())
    events.length = 0
    failRemove = false
    failPurge = false
    purgedSlugs.length = 0
    failDatabasePurge = false
    id = "delete-" + crypto.randomUUID().slice(0, 10)
    other = id + "-other"
    owner = id + "-owner"
    member = id + "-member"
    const now = new Date()
    await db.insert(users).values(
      [owner, member].map((user) => ({
        id: user,
        email: user + "@test.invalid",
        display_name: "Test account",
        created_at: now,
        updated_at: now,
      }))
    )
    await db.insert(projects).values(
      [id, other].map((org) => ({
        id: org,
        name: org,
        slug: org,
        owner_id: owner,
        created_at: now,
      }))
    )
    await db.insert(memberships).values(
      [owner, member].map((user) => ({
        id: user,
        org_id: id,
        user_id: user,
        role: user === owner ? "owner" : "member",
        accepted_at: now,
      }))
    )
    await db
      .insert(application_projects)
      .values({ id, org_id: id, name: "Catalogue" })
    await db.insert(apps).values(
      [id, other].map((org) => ({
        id: org,
        name: org,
        project_id: org,
        slug: org + "-slug",
        created_at: now,
        updated_at: now,
        status: "running" as const,
      }))
    )
    await db
      .insert(domains)
      .values({ id, app_id: id, hostname: id + ".invalid" })
    await db.insert(env_vars).values({
      id,
      app_id: id,
      key: "INTERNAL_NAME",
      value: null,
      value_enc: Buffer.from("enc"),
      value_nonce: Buffer.from("nonce"),
      secret: true,
    })
    await db.insert(preview_deployments).values({
      id: id + ":pr-1",
      app_id: id,
      pr_number: 1,
      head_sha: "a".repeat(40),
      domain: "preview-" + id + ".invalid",
      status: "running",
    })
    await db.insert(services).values({
      id,
      name: "Search",
      project_id: id,
      slug: id,
      template_id: "meilisearch",
      compose_raw: "private compose",
      runtime_mode: "docker",
      container_ids: [id + "-service"],
      status: "running",
    })
    await db.insert(databases).values(
      (["managed", "external"] as const).map((mode) => ({
        id: id + mode,
        name: mode,
        kind: "postgres" as const,
        management_mode: mode,
        plan: "small" as const,
        project_id: id,
        volume_name: id + mode,
        container_id: id + "-" + mode,
        status: "running" as const,
      }))
    )
    await db.insert(cloudflare_connections).values({
      id,
      org_id: id,
      api_token_enc: Buffer.alloc(32),
      api_token_nonce: Buffer.alloc(12),
    })
    await db.insert(cloudflare_tunnels).values({
      id,
      connection_id: id,
      name: "Lab tunnel",
      account_id: "fixture",
      service_id: id,
    })
  })
  afterEach(async () => {
    await db.delete(cloudflare_tunnels).where(eq(cloudflare_tunnels.id, id))
    await db.delete(projects).where(inArray(projects.id, [id, other]))
    await db.delete(users).where(inArray(users.id, [owner, member]))
    await cleanup()
  })
  async function review() {
    const preview = await deletionPreviewForOwner(db, owner, id)
    if (!preview) throw new Error("missing preview")
    return { preview, challenge: { confirm: id, revision: preview.revision } }
  }

  it("runs the preview and confirmation routes with the account's real role and second-factor check", async () => {
    const { createOrganizationsRouter } =
      await import("../../src/routes/organizations")
    let actor = member
    const router = new Hono<{ Variables: { user: { id: string } } }>()
    router.use("*", async (c, next) => {
      c.set("user", { id: actor })
      await next()
    })
    router.route("/organizations", createOrganizationsRouter(db))
    const base = "/organizations/" + id
    const preview = () => router.request(base + "/deletion-preview")
    expect((await preview()).status).toBe(403)
    actor = owner
    const response = await preview()
    expect(response.status).toBe(200)
    const { revision } = (await response.json()) as { revision: string }
    const confirm = () =>
      router.request(base, {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ confirm: id, revision }),
      })
    const blocked = await confirm()
    expect(blocked.status).toBe(403)
    expect(await blocked.json()).toMatchObject({
      error: { code: "SECOND_FACTOR_REQUIRED" },
    })
    expect(events).toHaveLength(0)
    await db.insert(backup_codes).values({
      id,
      user_id: owner,
      code_hash: "fake-test-hash",
      created_at: new Date(),
    })
    expect((await confirm()).status).toBe(204)
    expect((await preview()).status).toBe(404)
  })

  it("shows only the owner's affected resources, deletes them and preserves external data", async () => {
    expect(await deletionPreviewForOwner(db, member, id)).toBeNull()
    const { preview, challenge } = await review()
    const serialized = JSON.stringify(preview)
    for (const hidden of [
      "INTERNAL_NAME",
      "private value",
      "private compose",
      "@test.invalid",
      other,
    ])
      expect(serialized).not.toContain(hidden)
    const groups = Object.fromEntries(preview.groups.map((g) => [g.kind, g]))
    expect(groups.apps?.names).toEqual([id])
    expect(groups.projects?.names).toEqual(["Catalogue"])
    expect(groups.services?.names).toEqual(["Search"])
    expect(groups.domains?.names).toEqual([id + ".invalid"])
    expect(groups.variables).toMatchObject({ count: 1, names: [] })
    expect(groups.databases?.names).toEqual(["managed (postgres)"])
    expect(groups.externalDatabases?.names).toEqual(["external (postgres)"])
    expect(events).toHaveLength(0)
    expect(
      await deleteOrganizationForUser(db, member, id, challenge, allowed)
    ).toEqual({ ok: false, reason: "forbidden" })
    expect(
      await deleteOrganizationForUser(
        db,
        owner,
        id,
        challenge,
        async () => false
      )
    ).toEqual({ ok: false, reason: "second_factor" })
    expect(events).toHaveLength(0)
    expect(
      await deleteOrganizationForUser(db, owner, id, challenge, allowed)
    ).toEqual({ ok: true })
    expect(events).toEqual([
      "preview:" + id,
      "app:" + id,
      "stop:" + id + "-service",
      "route:" + id,
      "stop:" + id + "-managed",
      "remove:" + id + "-managed",
      // Volumes go last, once nothing else can fail.
      "remove:" + id + "-service",
      "erase:" + id,
      `erase-db ${id}managed /var/lib/ploydok/volumes/${id}managed postgres:16-alpine`,
      "purge:" + id,
    ])
    // Read before the rows went: it names the Compose volume directory.
    expect(purgedSlugs).toEqual([id + "-slug"])
    expect(
      await db.select().from(projects).where(eq(projects.id, id))
    ).toHaveLength(0)
    expect(
      await db.select().from(services).where(eq(services.project_id, id))
    ).toHaveLength(0)
    expect(
      await db.select().from(databases).where(eq(databases.project_id, id))
    ).toHaveLength(0)
    expect(
      await db.select().from(apps).where(eq(apps.project_id, id))
    ).toHaveLength(0)
    expect(
      await db.select().from(apps).where(eq(apps.project_id, other))
    ).toHaveLength(1)
    expect(
      await db.select().from(users).where(eq(users.id, member))
    ).toHaveLength(1)
  })
  it("rejects replaced resources, wrong names, and active builds before teardown", async () => {
    const { challenge } = await review()
    expect(
      await deleteOrganizationForUser(
        db,
        owner,
        id,
        { ...challenge, confirm: other },
        allowed
      )
    ).toEqual({ ok: false, reason: "changed" })
    await db
      .update(domains)
      .set({ id: id + "-new" })
      .where(eq(domains.app_id, id))
    expect(
      await deleteOrganizationForUser(db, owner, id, challenge, allowed)
    ).toEqual({ ok: false, reason: "changed" })
    await db.update(apps).set({ status: "building" }).where(eq(apps.id, id))
    const { preview, challenge: fresh } = await review()
    expect(preview.busy).toBe(true)
    expect(
      await deleteOrganizationForUser(db, owner, id, fresh, allowed)
    ).toEqual({ ok: false, reason: "busy" })
    expect(events).toHaveLength(0)
  })
  it("keeps the workspace and rows when runtime cleanup fails", async () => {
    const { challenge } = await review()
    failRemove = true
    expect(
      await deleteOrganizationForUser(db, owner, id, challenge, allowed)
    ).toEqual({ ok: false, reason: "cleanup_failed" })
    expect((await review()).challenge).toEqual(challenge)
    expect(
      await db.select().from(services).where(eq(services.project_id, id))
    ).toHaveLength(1)
    expect(events).toContain("stop:" + id + "-service")
    expect(events).not.toContain("remove:" + id + "-service")
    expect(events).not.toContain("purge:" + id)
    expect(events.some((event) => event.startsWith("erase-db"))).toBe(false)
    failRemove = false
    expect(
      await deleteOrganizationForUser(db, owner, id, challenge, allowed)
    ).toEqual({ ok: true })
  })
  it("keeps the records after a failed purge so that a retry finishes", async () => {
    const { challenge } = await review()
    failPurge = true
    expect(
      await deleteOrganizationForUser(db, owner, id, challenge, allowed)
    ).toEqual({ ok: false, reason: "cleanup_failed" })
    failPurge = false
    expect(
      await deleteOrganizationForUser(db, owner, id, challenge, allowed)
    ).toEqual({ ok: true })
    expect(events.filter((event) => event === "purge:" + id)).toHaveLength(2)
  })
  it("keeps the records when the data of a database cannot be erased", async () => {
    const { challenge } = await review()
    failDatabasePurge = true
    expect(
      await deleteOrganizationForUser(db, owner, id, challenge, allowed)
    ).toEqual({ ok: false, reason: "cleanup_failed" })
    expect(
      await db.select().from(databases).where(eq(databases.project_id, id))
    ).toHaveLength(2)
    failDatabasePurge = false
    expect(
      await deleteOrganizationForUser(db, owner, id, challenge, allowed)
    ).toEqual({ ok: true })
  })
})
