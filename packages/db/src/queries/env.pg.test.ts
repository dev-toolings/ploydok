// SPDX-License-Identifier: AGPL-3.0-only
/**
 * env.pg.test.ts — env var queries against Postgres
 *
 * Requires PLOYDOK_TEST_PG_URL — skipped if absent.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import postgres from "postgres"
import { drizzle } from "drizzle-orm/postgres-js"
import { migrate } from "drizzle-orm/postgres-js/migrator"
import { join } from "node:path"
import { eq } from "drizzle-orm"
import { nanoid } from "nanoid"
import { createDb } from "../client"
import { apps, env_vars, projects, users } from "../schema"
import { decryptField, encryptField } from "../field-crypto"
import { listEnvForApp, readEnvVarValue, upsertEnvVars } from "./env"

const PG_URL = Bun.env["PLOYDOK_TEST_PG_URL"]
const MIGRATIONS_DIR = join(import.meta.dir, "../../migrations")
const FIXTURE_MASTER_KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="

const skip = !PG_URL
if (skip) {
  console.log(
    "[env.pg.test] PLOYDOK_TEST_PG_URL not set — skipping Postgres tests"
  )
}

describe.skipIf(skip)("env var queries", () => {
  const db = createDb(PG_URL!)
  let sql: ReturnType<typeof postgres>

  let userId: string
  let projectId: string
  let appId: string

  beforeAll(async () => {
    process.env.MASTER_KEY ??= FIXTURE_MASTER_KEY
    sql = postgres(PG_URL!, { max: 1 })
    await migrate(drizzle(sql), { migrationsFolder: MIGRATIONS_DIR })

    const now = new Date()
    userId = `env-user-${nanoid(6)}`
    projectId = `env-proj-${nanoid(6)}`
    appId = `env-app-${nanoid(6)}`

    await db.insert(users).values({
      id: userId,
      email: `env-test-${userId}@example.com`,
      display_name: "Test User",
      created_at: now,
      updated_at: now,
      recovery_token_hash: null,
      recovery_expires_at: null,
    })

    await db.insert(projects).values({
      id: projectId,
      owner_id: userId,
      name: "Test Project",
      slug: `slug-${projectId}`,
      created_at: now,
    })

    await db.insert(apps).values({
      id: appId,
      project_id: projectId,
      name: "Test App",
      slug: `app-${appId}`,
      created_at: now,
      updated_at: now,
    })
  })

  afterAll(async () => {
    await db
      .delete(users)
      .where(eq(users.id, userId))
      .catch(() => {})
    await sql.end()
  })

  it("encrypts values on upsert and never stores plaintext", async () => {
    const rows = await upsertEnvVars(db, appId, [
      { key: "DATABASE_URL", value: "postgres://localhost/db", secret: false },
      { key: "API_SECRET", value: "super-secret", secret: true },
    ])

    expect(rows).toHaveLength(2)
    for (const row of rows) {
      expect(row.value).toBeNull()
      expect(row.value_enc).toBeTruthy()
      expect(row.value_nonce).toBeTruthy()
      expect(
        Buffer.from(row.value_enc!).includes(Buffer.from("super-secret"))
      ).toBe(false)
      expect(
        Buffer.from(row.value_enc!).includes(
          Buffer.from("postgres://localhost/db")
        )
      ).toBe(false)
    }

    const listed = await listEnvForApp(db, appId)
    const secret = listed.find((row) => row.key === "API_SECRET")
    const plain = listed.find((row) => row.key === "DATABASE_URL")
    expect(await readEnvVarValue(secret!)).toBe("super-secret")
    expect(await readEnvVarValue(plain!)).toBe("postgres://localhost/db")
    expect(await decryptField(secret!.value_enc!, secret!.value_nonce!)).toBe(
      "super-secret"
    )
  })

  it("replaces the previous set", async () => {
    await upsertEnvVars(db, appId, [
      { key: "OLD_VAR", value: "old", secret: false },
    ])
    const rows = await upsertEnvVars(db, appId, [
      { key: "NEW_VAR", value: "new", secret: false },
    ])
    expect(rows.map((row) => row.key)).toEqual(["NEW_VAR"])
    expect(await readEnvVarValue(rows[0]!)).toBe("new")
  })

  it("reads leftover plaintext until the row is encrypted", async () => {
    await db.delete(env_vars).where(eq(env_vars.app_id, appId))
    const id = nanoid()
    await db.insert(env_vars).values({
      id,
      app_id: appId,
      key: "LEGACY",
      value: "still-plain",
      secret: false,
    })
    const [row] = await listEnvForApp(db, appId)
    expect(await readEnvVarValue(row!)).toBe("still-plain")

    const encrypted = await encryptField("still-plain")
    await db
      .update(env_vars)
      .set({
        value: null,
        value_enc: encrypted.enc,
        value_nonce: encrypted.nonce,
      })
      .where(eq(env_vars.id, id))
    const [updated] = await listEnvForApp(db, appId)
    expect(updated!.value).toBeNull()
    expect(await readEnvVarValue(updated!)).toBe("still-plain")
  })
})
