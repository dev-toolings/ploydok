// SPDX-License-Identifier: AGPL-3.0-only
import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test"
import { eq } from "drizzle-orm"
import { Hono } from "hono"
import { nanoid } from "nanoid"
import {
  application_projects,
  application_shared_variables,
  app_db_links,
  apps,
  databases,
  memberships,
  projects,
  services,
  totp_secrets,
  users,
  type Db,
} from "@ploydok/db"
import * as singletons from "../../src/debug/singletons"
import type { AuthUser } from "../../src/auth/middleware"
import { makeTestDb, TEST_PG_URL } from "../helpers/db-helpers"
import { createApplicationProjectsRouter } from "../../src/routes/application-projects"

const user = {
  id: nanoid(),
  email: `${nanoid()}@example.test`,
  display_name: "Test",
  session_id: nanoid(),
}
function client(db: Db, principal?: AuthUser) {
  const app = new Hono<{ Variables: { user: AuthUser } }>()
  app.use("*", async (c, next) => {
    if (principal) c.set("user", principal)
    await next()
  })
  app.route("/application-projects", createApplicationProjectsRouter(db))
  return (path: string, body?: unknown, method = body ? "POST" : "GET") =>
    app.request(`/application-projects${path}`, {
      method,
      headers: { "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
}

it("requires authentication and scopes for the entire inventory", async () => {
  const url = "?organizationId=org"
  expect((await client({} as Db)(url)).status).toBe(401)
  const limited = client({} as Db, {
    ...user,
    token_scopes: ["apps:read", "apps:write"],
  })
  expect((await limited(url)).status).toBe(403)
  expect(
    (await limited("", { organizationId: "org", name: "Test" })).status
  ).toBe(403)
})

it("rejects empty names and invalid moves before querying", async () => {
  const request = client({} as Db, user)
  const organizationId = "org"
  expect((await request("", { organizationId, name: "  " })).status).toBe(400)
  expect(
    (await request("/move", { organizationId, projectId: null, resources: [] }))
      .status
  ).toBe(400)
})

describe.skipIf(!TEST_PG_URL)("application projects", () => {
  let db: Db
  let cleanup: () => Promise<void>
  let request: ReturnType<typeof client>
  const organizationId = nanoid()
  const otherId = nanoid()
  const memberOrgId = nanoid()
  const pendingId = nanoid()
  const query = `?organizationId=${organizationId}`
  const resources = [
    { type: "app", id: nanoid() },
    { type: "database", id: nanoid() },
    { type: "service", id: nanoid() },
  ] as const
  const otherServiceId = nanoid()

  beforeAll(async () => {
    ;({ db, cleanup } = await makeTestDb())
    request = client(db, user)
    const now = new Date()
    await db.insert(users).values({
      id: user.id,
      email: user.email,
      display_name: user.display_name,
      created_at: now,
      updated_at: now,
    })
    for (const id of [organizationId, otherId, memberOrgId, pendingId]) {
      await db.insert(projects).values({
        id,
        owner_id: user.id,
        name: "Test",
        slug: id,
        created_at: now,
      })
      await db.insert(memberships).values({
        id: nanoid(),
        org_id: id,
        user_id: user.id,
        invited_at: now,
        role: id === memberOrgId ? "member" : "owner",
        accepted_at: id === pendingId ? null : now,
      })
    }
    await db.insert(apps).values({
      id: resources[0].id,
      project_id: organizationId,
      name: "Website",
      slug: resources[0].id,
    })
    await db.insert(databases).values({
      id: resources[1].id,
      project_id: organizationId,
      name: "Storage",
      kind: "postgres",
      plan: "small",
      volume_name: resources[1].id,
    })
    for (const [id, project_id] of [
      [resources[2].id, organizationId],
      [otherServiceId, otherId],
    ] as const) {
      await db.insert(services).values({
        id,
        project_id,
        name: "Cache",
        slug: id,
        template_id: "cache",
        compose_raw: "",
      })
    }
  })

  afterAll(async () => {
    if (db) await db.delete(users).where(eq(users.id, user.id))
    await cleanup?.()
  })

  async function create(org: string, name: string) {
    const response = await request("", { organizationId: org, name })
    expect(response.status).toBe(201)
    return (
      (await response.json()) as { project: { id: string; name: string } }
    ).project
  }

  it("rejects pending invitations and limits members to reading", async () => {
    expect((await request(`?organizationId=${pendingId}`)).status).toBe(403)
    expect(
      await (await request(`?organizationId=${memberOrgId}`)).json()
    ).toMatchObject({ canManage: false })
    expect(
      (await request("", { organizationId: memberOrgId, name: "Test" })).status
    ).toBe(403)
  })

  it("only exposes visible project resources to members without host measurements", async () => {
    const id = nanoid()
    await db
      .insert(application_projects)
      .values({ id, org_id: memberOrgId, name: "Shared" })
    const values = {
      project_id: memberOrgId,
      application_project_id: id,
      name: "Shared",
      slug: nanoid(),
    }
    await db.insert(apps).values({ ...values, id: nanoid(), status: "running" })
    await db.insert(services).values({
      ...values,
      id: nanoid(),
      template_id: "cache",
      compose_raw: "",
    })
    const response = await request(
      `/${id}/overview?organizationId=${memberOrgId}`
    )
    expect(response.status).toBe(200)
    const result = (await response.json()) as { resources: unknown[] }
    expect(result.resources).toHaveLength(1)
    expect(result).toMatchObject({
      canManage: false,
      usage: null,
      resources: [{ type: "app", usage: null }],
    })
    expect(
      (await request(`/${id}/overview?organizationId=${pendingId}`)).status
    ).toBe(403)
  })

  it("keeps Production, custom environments, moves and dependencies scoped", async () => {
    const project = await create(organizationId, "Environments")
    const foreign = await create(otherId, "Foreign")
    const root = "/" + project.id
    const path = root + "/environments" + query
    expect((await request(path, { name: "production" })).status).toBe(409)
    const result = await request(path, { name: "Staging" })
    expect(result.status).toBe(201)
    const { environment } = (await result.json()) as {
      environment: { name: string; id: string }
    }
    expect((await request(path, { name: " STAGING " })).status).toBe(409)
    const environmentId = environment.id
    const selected = query + "&environmentId=" + environmentId
    const deletion = root + "/environments/" + environmentId + query
    const move = {
      organizationId,
      projectId: project.id,
      resources,
      environmentId,
    }
    expect((await request("/move", { ...move, projectId: null })).status).toBe(
      400
    )
    expect(
      (
        await request("/move", {
          ...move,
          organizationId: otherId,
          projectId: foreign.id,
          resources: [{ id: otherServiceId, type: "service" }],
        })
      ).status
    ).toBe(404)
    expect((await request("/move", move)).status).toBe(200)
    expect((await request(deletion, undefined, "DELETE")).status).toBe(409)
    expect(
      await (await request(root + "/overview" + query)).json()
    ).toMatchObject({
      health: "empty",
      environmentId: null,
      project: { environments: [environment] },
    })
    expect(
      (await request(root + "/overview" + query + "&environmentId=missing"))
        .status
    ).toBe(404)
    const link = nanoid()
    await db
      .insert(app_db_links)
      .values({
        id: link,
        app_id: resources[0].id,
        database_id: resources[1].id,
      })
    expect(
      await (await request(root + "/dependencies" + selected)).json()
    ).toEqual({
      edges: [
        {
          kind: "database",
          source: "app:" + resources[0].id,
          target: "database:" + resources[1].id,
        },
      ],
    })
    expect(
      await (await request(root + "/dependencies" + query)).json()
    ).toEqual({ edges: [] })
    expect(
      (await request("/move", { ...move, environmentId: null })).status
    ).toBe(200)
    expect((await request(deletion, undefined, "DELETE")).status).toBe(200)
    expect((await request(root + "/overview" + selected)).status).toBe(404)
    await db.delete(app_db_links).where(eq(app_db_links.id, link))
    expect((await request(root + query, undefined, "DELETE")).status).toBe(200)
  })

  it("scopes names, moves and deletes to one organization and rolls back a partial move", async () => {
    const project = await create(organizationId, "  Website  ")
    expect(project.name).toBe("Website")
    expect(
      (await request("", { organizationId, name: "website" })).status
    ).toBe(409)
    const foreign = await create(otherId, "Website")
    expect((await request(`/${foreign.id}/overview${query}`)).status).toBe(404)
    expect(
      await (await request(`/${project.id}/overview${query}`)).json()
    ).toMatchObject({
      project,
      health: "empty",
      resources: [],
      usage: null,
    })
    expect(
      (await request(`/${foreign.id}${query}`, undefined, "DELETE")).status
    ).toBe(404)
    expect(
      (
        await request("/move", {
          organizationId,
          projectId: foreign.id,
          resources,
        })
      ).status
    ).toBe(404)
    const move = { organizationId, projectId: project.id, resources }
    expect(
      (
        await request("/move", {
          ...move,
          resources: [...resources, { type: "service", id: otherServiceId }],
        })
      ).status
    ).toBe(404)
    expect(await (await request(query)).json()).toEqual({
      canManage: true,
      projects: [project],
      assignments: [],
    })
    expect((await request("/move", move)).status).toBe(200)
    const agent = spyOn(singletons, "getSharedAgent").mockReturnValue({
      listContainers: async () => {
        throw new Error("offline")
      },
    } as never)
    try {
      const overview = (await (
        await request(`/${project.id}/overview${query}`)
      ).json()) as {
        resources: Array<{ id: string }>
      }
      expect(overview).toMatchObject({
        monitoringUnavailable: true,
        usage: null,
      })
      expect(overview.resources.map((row) => row.id).sort()).toEqual(
        resources.map((r) => r.id).sort()
      )
    } finally {
      agent.mockRestore()
    }
    expect(await (await request(query)).json()).toMatchObject({
      assignments: resources.map((resource) => ({
        ...resource,
        projectId: project.id,
      })),
    })
    expect(
      (
        await request("/move", {
          ...move,
          projectId: null,
          resources: [resources[0]],
        })
      ).status
    ).toBe(200)
    expect(await (await request(query)).json()).toMatchObject({
      assignments: resources
        .slice(1)
        .map((resource) => ({ ...resource, projectId: project.id })),
    })
    expect(
      (await request(`/${project.id}${query}`, undefined, "DELETE")).status
    ).toBe(200)
    for (const table of [apps, databases, services]) {
      expect(
        await db
          .select({ project: table.application_project_id })
          .from(table)
          .where(eq(table.project_id, organizationId))
      ).toEqual([{ project: null }])
    }
  })

  it("requires the secret scope and a second factor to delete a project with variables", async () => {
    const project = await create(organizationId, "Secrets")
    const blob = Buffer.from("x")
    await db.insert(application_shared_variables).values({
      id: nanoid(),
      application_project_id: project.id,
      scope: "project",
      key: "SITE_NAME",
      value_enc: blob,
      value_nonce: blob,
    })
    const url = `/${project.id}${query}`
    const limited = client(db, {
      ...user,
      token_scopes: ["apps:write", "databases:write", "services:write"],
    })
    expect((await limited(url, undefined, "DELETE")).status).toBe(403)
    const unenrolled = await request(url, undefined, "DELETE")
    expect(unenrolled.status).toBe(403)
    expect(await unenrolled.json()).toMatchObject({
      error: { code: "SECOND_FACTOR_REQUIRED" },
    })
    await db.insert(totp_secrets).values({
      id: nanoid(),
      user_id: user.id,
      secret_encrypted: "fixture",
      verified_at: new Date(),
    })
    expect((await limited(url, undefined, "DELETE")).status).toBe(403)
    const kept = () =>
      db
        .select({ id: application_shared_variables.id })
        .from(application_shared_variables)
        .where(
          eq(application_shared_variables.application_project_id, project.id)
        )
    expect(await kept()).toHaveLength(1)
    expect((await request(url, undefined, "DELETE")).status).toBe(200)
    expect(await kept()).toHaveLength(0)
  })
})
