// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { createHash } from "node:crypto"
import { Hono } from "hono"
import { eq } from "drizzle-orm"
import {
  memberships,
  projects,
  secrets,
  storage_destinations,
  users,
  type Db,
} from "@ploydok/db"
import type { AuthUser } from "../../src/auth/middleware"
import type { ObjectStoreConfig } from "../../src/storage/object-store"
import { cloudflareFixture } from "../helpers/cloudflare"
import { makeTestDb, TEST_PG_URL } from "../helpers/db-helpers"
import { createCloudflareRouter, type CloudflareEnv } from "../../src/routes/cloudflare"
import { createStorageDestinationsRouter } from "../../src/routes/storage-destinations"

describe.skipIf(!TEST_PG_URL)("R2 destination from the connection", () => {
  let db: Db
  let cf: ReturnType<typeof cloudflareFixture>
  let org: string
  let owner: AuthUser & { token_scopes?: string[] }
  let router: Hono<CloudflareEnv>
  let checked: ObjectStoreConfig[]

  async function send(method: string, path: string, body?: object) {
    const res = await router.request(`/orgs/${org}${path}`, {
      method,
      headers: { "content-type": "application/json" },
      ...(body && { body: JSON.stringify(body) }),
    })
    const text = await res.text()
    for (const { value } of cf.r2Tokens.values()) {
      expect(text).not.toContain(value)
      expect(text).not.toContain(sha256(value))
    }
    return { status: res.status, data: JSON.parse(text) }
  }
  const sha256 = (value: string) =>
    createHash("sha256").update(value).digest("hex")
  const create = (input: object = {}) =>
    send("POST", "/storage-destinations/cloudflare-r2", {
      id: crypto.randomUUID(),
      name: "Backups R2",
      accountId: cf.accountId,
      jurisdiction: "eu",
      bucket: "nightly",
      createBucket: true,
      ...input,
    })
  const stored = () =>
    db
      .select()
      .from(storage_destinations)
      .where(eq(storage_destinations.org_id, org))

  beforeEach(async () => {
    ;({ db } = await makeTestDb())
    cf = cloudflareFixture()
    checked = []
    org = "r2-" + crypto.randomUUID().slice(0, 10)
    owner = {
      id: "owner-" + org,
      display_name: "Owner",
      email: org + "@invalid.test",
      session_id: "session",
    }
    const now = new Date()
    await db.insert(users).values({
      id: owner.id,
      email: owner.email,
      display_name: "Owner",
      created_at: now,
      updated_at: now,
    })
    await db.insert(projects).values({
      id: org,
      name: org,
      slug: org,
      owner_id: owner.id,
      created_at: now,
    })
    await db.insert(memberships).values({
      id: owner.id,
      org_id: org,
      user_id: owner.id,
      role: "owner",
      accepted_at: now,
    })
    router = new Hono<CloudflareEnv>()
    router.use("*", async (c, next) => {
      c.set("user", owner)
      await next()
    })
    const { fetchFn } = cf
    router.route("/orgs", createCloudflareRouter(db, { fetchFn }))
    router.route(
      "/orgs",
      createStorageDestinationsRouter(db, {
        fetchFn,
        waitForKey: async (config) => void checked.push(config),
      })
    )
    const token = await send("PUT", "/cloudflare/connection", {
      api_token: "t".repeat(40),
    })
    expect(token.status).toBe(200)
  })

  afterEach(async () => {
    await db.delete(projects).where(eq(projects.id, org))
    await db.delete(users).where(eq(users.id, owner.id))
    await db.$client.end()
  })

  it("lists every page of the buckets of one jurisdiction", async () => {
    for (const key of ["eu/a-one", "eu/b-two", "default/other"])
      cf.buckets.add(key)
    const query = `?accountId=${cf.accountId}&jurisdiction=eu`
    expect((await send("GET", "/cloudflare/r2/buckets" + query)).data).toEqual({
      buckets: ["a-one", "b-two"],
    })
  })

  it("creates the bucket, a key for it alone, and the destination", async () => {
    const { status, data } = await create()
    expect(status).toBe(201)
    expect(data.destination).toMatchObject({
      provider: "cloudflare-r2",
      bucket: "nightly",
      endpoint: `https://${cf.accountId}.eu.r2.cloudflarestorage.com`,
      credentialsConfigured: true,
    })
    expect([...cf.buckets]).toEqual(["eu/nightly"])
    const [token] = [...cf.r2Tokens.values()]
    expect(token!.policies).toEqual([
      {
        effect: "allow",
        resources: {
          [`com.cloudflare.edge.r2.bucket.${cf.accountId}_eu_nightly`]: "*",
        },
        permission_groups: [{ id: "write-group" }],
      },
    ])
    expect(checked[0]!.credentials).toMatchObject({
      accessKeyId: token!.id,
      secretAccessKey: sha256(token!.value),
    })
  })

  it("reuses the bucket when a first attempt stopped before the key", async () => {
    cf.behavior.rejectTokens = true
    const refused = await create()
    expect(refused.status).toBe(403)
    expect(refused.data.error.code).toBe("CF_PERMISSION")
    expect(await stored()).toHaveLength(0)
    cf.behavior.rejectTokens = false
    expect((await create()).status).toBe(201)
    expect(
      cf.calls.filter((call) => call.startsWith("POST") && call.includes("/r2/"))
    ).toHaveLength(1)
  })

  it("revokes its key with the destination, and says when it could not", async () => {
    const first = (await create()).data.destination.id
    expect((await send("DELETE", "/storage-destinations/" + first)).data).toEqual(
      { ok: true }
    )
    expect(cf.r2Tokens.size).toBe(0)
    const second = "/storage-destinations/" + (await create()).data.destination.id
    cf.behavior.rejectTokens = true
    const refused = await send("DELETE", second)
    expect(refused.status).toBe(409)
    expect(refused.data.error.code).toBe("CF_R2_KEY")
    // Nothing is lost: the same request works once Cloudflare answers.
    expect(await stored()).toHaveLength(1)
    cf.behavior.rejectTokens = false
    expect((await send("DELETE", second)).status).toBe(200)
    expect(cf.r2Tokens.size).toBe(0)
    const third = "/storage-destinations/" + (await create()).data.destination.id
    cf.behavior.rejectTokens = true
    expect((await send("DELETE", third + "?force=true")).status).toBe(200)
    expect(await stored()).toHaveLength(0)
  })

  it("keeps a replaced key to revoke until Cloudflare confirms", async () => {
    const path = "/storage-destinations/" + (await create()).data.destination.id
    const credentials = { accessKeyId: "pasted", secretAccessKey: "pasted" }
    cf.behavior.rejectTokens = true
    expect((await send("PATCH", path, { credentials })).data.warning).toBe(
      "CF_R2_KEY"
    )
    expect(cf.r2Tokens.size).toBe(1)
    cf.behavior.rejectTokens = false
    expect((await send("DELETE", path)).status).toBe(200)
    expect(cf.r2Tokens.size).toBe(0)
  })

  it("does not disconnect Cloudflare while it holds keys to revoke", async () => {
    const path = "/storage-destinations/" + (await create()).data.destination.id
    const refused = await send("DELETE", "/cloudflare/connection")
    expect(refused.data.error.code).toBe("CF_IN_USE")
    await send("DELETE", path)
    expect((await send("DELETE", "/cloudflare/connection")).status).toBe(200)
  })

  it("refuses an API token that cannot revoke its keys", async () => {
    const path = "/storage-destinations/" + (await create()).data.destination.id
    const replace = () =>
      send("PUT", "/cloudflare/connection", { api_token: "u".repeat(40) })
    cf.behavior.rejectTokens = true
    expect((await replace()).data.error.code).toBe("CF_IN_USE")
    cf.behavior.rejectTokens = false
    expect((await replace()).status).toBe(200)
    expect((await send("DELETE", path)).status).toBe(200)
  })

  it("asks before it forgets a key it cannot read", async () => {
    const id = (await create()).data.destination.id
    const path = "/storage-destinations/" + id
    const corrupt = () =>
      db
        .update(secrets)
        .set({ value_ciphertext: Buffer.from("unreadable") })
        .where(eq(secrets.project_id, org))
    await corrupt()
    expect((await send("DELETE", path)).data.error.code).toBe("CF_R2_KEY")
    const credentials = { accessKeyId: "pasted", secretAccessKey: "pasted" }
    expect((await send("PATCH", path, { credentials })).data.warning).toBe(
      "CF_R2_KEY_UNKNOWN"
    )
    await corrupt()
    expect((await send("DELETE", path + "?force=true")).status).toBe(200)
  })

  it("refuses another bucket without new credentials", async () => {
    const path = "/storage-destinations/" + (await create()).data.destination.id
    const refused = await send("PATCH", path, { bucket: "other" })
    expect(refused.data.error.code).toBe("R2_KEY_BOUND")
    expect((await send("PATCH", path, { name: "Renamed" })).status).toBe(200)
  })

  it("makes one destination and one key when a creation is sent again", async () => {
    const id = crypto.randomUUID()
    const answers = await Promise.all([create({ id }), create({ id })])
    answers.push(await create({ id }))
    for (const { data } of answers) expect(data.destination.id).toBe(id)
    expect(await stored()).toHaveLength(1)
    expect(cf.r2Tokens.size).toBe(1)
    const other = await create({ id, bucket: "other" })
    expect(other.data.error.code).toBe("CF_CONFLICT")
  })

  it("revokes its key once replaced, and never touches a pasted one", async () => {
    const { id } = (await create()).data.destination
    const credentials = { accessKeyId: "pasted", secretAccessKey: "pasted" }
    await send("PATCH", "/storage-destinations/" + id, { credentials })
    expect(cf.r2Tokens.size).toBe(0)
    const before = cf.calls.length
    await send("DELETE", "/storage-destinations/" + id)
    expect(cf.calls).toHaveLength(before)
    expect(
      await db.select().from(secrets).where(eq(secrets.project_id, org))
    ).toHaveLength(0)
  })

  it("refuses another account and a token limited to storage", async () => {
    const other = await create({ accountId: "c".repeat(32) })
    expect(other.data.error.code).toBe("CF_ZONE")
    owner = { ...owner, token_scopes: ["storage:write"] }
    expect((await create()).status).toBe(403)
    expect(cf.r2Tokens.size).toBe(0)
  })
})
