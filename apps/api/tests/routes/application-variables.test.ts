// SPDX-License-Identifier: AGPL-3.0-only
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test"
import { eq } from "drizzle-orm"
import { Hono } from "hono"
import { nanoid } from "nanoid"
import {
  application_environments,
  application_projects,
  application_shared_variables,
  apps,
  memberships,
  projects,
  secrets,
  totp_secrets,
  users,
  type Db,
} from "@ploydok/db"
import type { AuthUser } from "../../src/auth/middleware"
import { makeTestDb, TEST_PG_URL } from "../helpers/db-helpers"
import { buildEnvForDeploy, buildEnvPairForDeploy } from "../../src/secrets/resolver"
import { encryptSecret } from "../../src/secrets/crypto"
import { createApplicationVariablesRouter } from "../../src/routes/application-variables"

const principal = (): AuthUser => ({
  id: nanoid(),
  email: `${nanoid()}@example.test`,
  display_name: "Test",
  session_id: nanoid(),
})
const owner = principal()
const member = principal()
const unenrolled = principal()
const org = nanoid()
const project = nanoid()
const other = nanoid()
const staging = nanoid()
const productionApp = nanoid()
const stagingApp = nanoid()
const otherApp = nanoid()
const path = `/application-projects/${project}/variables?organizationId=${org}`
const stagePath = `${path}&environmentId=${staging}`

function client(db: Db, user?: AuthUser) {
  const app = new Hono<{ Variables: { user: AuthUser } }>()
  app.use("*", async (c, next) => {
    if (user) c.set("user", user)
    await next()
  })
  app.route("/application-projects", createApplicationVariablesRouter(db))
  return (url: string, method = "GET", body?: unknown) =>
    app.request(url, {
      method,
      headers: { "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
}

it("requires authentication and the matching secret scope", async () => {
  expect((await client({} as Db)(path)).status).toBe(401)
  const limited = client({} as Db, { ...owner, token_scopes: ["apps:read"] })
  for (const method of ["GET", "PUT", "DELETE"])
    expect((await limited(path, method)).status).toBe(403)
})

describe.skipIf(!TEST_PG_URL)("shared application variables", () => {
  let db: Db
  let cleanup: () => Promise<void>
  let request: ReturnType<typeof client>
  const now = new Date()
  const put = async (
    target: string,
    scope: string,
    value: string,
    key = "SITE_NAME"
  ) => {
    const response = await request(target, "PUT", { scope, key, value })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true })
  }
  beforeAll(async () => {
    ;({ db, cleanup } = await makeTestDb())
    request = client(db, owner)
    for (const u of [owner, member, unenrolled]) {
      await db.insert(users).values({
        id: u.id,
        email: u.email,
        display_name: "Test",
        created_at: now,
        updated_at: now,
      })
    }
    await db.insert(projects).values({
      id: org,
      name: "Test",
      slug: org,
      owner_id: owner.id,
      created_at: now,
    })
    for (const u of [owner, member, unenrolled]) {
      await db.insert(memberships).values({
        id: nanoid(),
        org_id: org,
        user_id: u.id,
        role: u === member ? "member" : "owner",
        accepted_at: now,
      })
    }
    await db
      .insert(application_projects)
      .values([project, other].map((id) => ({ id, org_id: org, name: id })))
    await db
      .insert(application_environments)
      .values({ id: staging, name: "Staging", application_project_id: project })
    for (const id of [productionApp, stagingApp, otherApp]) {
      await db.insert(apps).values({
        id,
        name: id,
        slug: id,
        project_id: org,
        application_project_id: id === otherApp ? other : project,
        application_environment_id: id === stagingApp ? staging : null,
      })
    }
    await db.insert(totp_secrets).values({
      id: nanoid(),
      user_id: owner.id,
      secret_encrypted: "fixture",
      verified_at: now,
    })
  })
  beforeEach(async () => {
    await db
      .delete(application_shared_variables)
      .where(eq(application_shared_variables.application_project_id, project))
  })
  afterAll(async () => {
    if (db)
      for (const u of [owner, member, unenrolled])
        await db.delete(users).where(eq(users.id, u.id))
    await cleanup?.()
  })

  it("enforces owner, second factor and project boundaries", async () => {
    const body = { key: "SITE_NAME", scope: "project", value: "test" }
    const visitor = client(db, member)
    expect((await visitor(path)).status).toBe(403)
    expect((await client(db, unenrolled)(path, "PUT", body)).status).toBe(403)
    expect((await request(path.replace(org, nanoid()))).status).toBe(403)
    expect((await request(stagePath.replace(project, other))).status).toBe(404)
    expect(
      (await request(stagePath.replace(project, other), "PUT", body)).status
    ).toBe(404)
    expect(
      (await request(path, "PUT", { ...body, key: "bad-key" })).status
    ).toBe(400)
    expect(
      (await request(path, "PUT", { ...body, scope: "invalid" })).status
    ).toBe(400)
  })

  it("encrypts values, lists metadata only and isolates runtime overrides from builds and previews", async () => {
    await put(path, "project", "Shared")
    await put(path, "environment", "Production")
    await put(stagePath, "environment", "Stage")
    await put(stagePath, "environment", "Updated")
    const vars = await db
      .select()
      .from(application_shared_variables)
      .where(eq(application_shared_variables.application_project_id, project))
    expect(vars.length).toBe(3)
    expect(
      vars.every((r) => r.value_enc.length > 16 && r.value_nonce.length > 0)
    ).toBe(true)
    const result = await request(stagePath)
    expect(result.status).toBe(200)
    const { variables } = (await result.json()) as {
      variables: Array<{ scope: string }>
    }
    expect(variables.map((v) => v.scope).sort()).toEqual([
      "environment",
      "project",
    ])
    for (const variable of variables)
      expect(Object.keys(variable).sort()).toEqual([
        "key",
        "scope",
        "updatedAt",
      ])
    for (const [id, value] of [
      [productionApp, "Production"],
      [stagingApp, "Updated"],
    ] as const) {
      const pair = await buildEnvPairForDeploy(db, id, "prod")
      expect(pair.runtime.SITE_NAME).toBe(value)
      expect(await buildEnvForDeploy(db, id, "prod")).toEqual(pair.runtime)
      expect(pair.build).toEqual({})
      expect(await buildEnvForDeploy(db, id, "prod", "build")).toEqual({})
      expect(await buildEnvPairForDeploy(db, id, "preview")).toEqual({
        build: {},
        runtime: {},
      })
      expect(await buildEnvForDeploy(db, id, "preview")).toEqual({})
    }
    expect(await buildEnvForDeploy(db, otherApp, "prod")).toEqual({})
    const removed = await request(stagePath, "DELETE", {
      scope: "environment",
      key: "SITE_NAME",
    })
    expect(removed.status).toBe(200)
    expect((await buildEnvForDeploy(db, stagingApp, "prod")).SITE_NAME).toBe(
      "Shared"
    )
    expect((await buildEnvForDeploy(db, productionApp, "prod")).SITE_NAME).toBe(
      "Production"
    )
  })

  it("gives explicit app secrets priority over inherited variables", async () => {
    await put(stagePath, "environment", "Inherited", "COLOR")
    const { enc, nonce } = await encryptSecret("Explicit")
    await db.insert(secrets).values({
      id: nanoid(),
      app_id: stagingApp,
      key: "COLOR",
      value_ciphertext: enc,
      nonce,
      scope: "prod",
      phase: "runtime",
      created_at: now,
    })
    expect((await buildEnvForDeploy(db, stagingApp, "prod")).COLOR).toBe(
      "Explicit"
    )
    expect(
      (await buildEnvPairForDeploy(db, stagingApp, "prod")).runtime.COLOR
    ).toBe("Explicit")
  })
})
