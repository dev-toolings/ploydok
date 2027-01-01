// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, describe, expect, it } from "bun:test"
import { eq } from "drizzle-orm"
import { nanoid } from "nanoid"
import { join } from "node:path"
import postgres from "postgres"
import { drizzle } from "drizzle-orm/postgres-js"
import { migrate } from "drizzle-orm/postgres-js/migrator"
import { apps, createDb, env_vars, projects, users } from "@ploydok/db"
import { backfillEnvVars } from "./env-vars-backfill"
import { decryptField } from "./field-crypto"

const testPgUrl = Bun.env.PLOYDOK_TEST_PG_URL
const skip = !testPgUrl
const fixtureMasterKey = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="
const MIGRATIONS_DIR = join(import.meta.dir, "../migrations")

describe.skipIf(skip)("env_vars plaintext backfill", () => {
  const ids: string[] = []

  afterEach(async () => {
    if (!testPgUrl) return
    const db = createDb(testPgUrl)
    for (const id of ids.splice(0)) {
      await db
        .delete(users)
        .where(eq(users.id, id))
        .catch(() => {})
    }
  })

  it("encrypts existing plaintext rows without losing values", async () => {
    process.env.MASTER_KEY ??= fixtureMasterKey
    const sql = postgres(testPgUrl!, { max: 1 })
    const migDb = drizzle(sql)
    await migrate(migDb, { migrationsFolder: MIGRATIONS_DIR })

    const db = createDb(testPgUrl!)
    const now = new Date()
    const userId = `envbf-user-${nanoid(6)}`
    const projectId = `envbf-proj-${nanoid(6)}`
    const appId = `envbf-app-${nanoid(6)}`
    const envId = nanoid()
    ids.push(userId)

    await db.insert(users).values({
      id: userId,
      email: `${userId}@test.local`,
      display_name: "Backfill User",
      created_at: now,
      updated_at: now,
    })
    await db.insert(projects).values({
      id: projectId,
      owner_id: userId,
      name: "Backfill Project",
      slug: `slug-${projectId}`,
      created_at: now,
    })
    await db.insert(apps).values({
      id: appId,
      project_id: projectId,
      name: "Backfill App",
      slug: `app-${appId}`,
      created_at: now,
      updated_at: now,
    })
    await db.insert(env_vars).values({
      id: envId,
      app_id: appId,
      key: "LEGACY_TOKEN",
      value: "keep-me",
      secret: true,
    })

    const first = await backfillEnvVars(migDb, fixtureMasterKey)
    expect(first.skipped).toBe(false)
    expect(first.encrypted).toBeGreaterThanOrEqual(1)

    const [row] = await db.select().from(env_vars).where(eq(env_vars.id, envId))
    expect(row!.value).toBeNull()
    expect(row!.value_enc).toBeTruthy()
    expect(
      await decryptField(row!.value_enc!, row!.value_nonce!, fixtureMasterKey)
    ).toBe("keep-me")

    const second = await backfillEnvVars(migDb, fixtureMasterKey)
    expect(second.encrypted).toBe(0)

    await sql.end()
  })

  it("skips when MASTER_KEY is missing so plaintext is not dropped", async () => {
    const sql = postgres(testPgUrl!, { max: 1 })
    const previous = process.env.MASTER_KEY
    delete process.env.MASTER_KEY
    try {
      const result = await backfillEnvVars(drizzle(sql))
      expect(result).toEqual({ encrypted: 0, skipped: true })
    } finally {
      if (previous !== undefined) process.env.MASTER_KEY = previous
      await sql.end()
    }
  })
})
