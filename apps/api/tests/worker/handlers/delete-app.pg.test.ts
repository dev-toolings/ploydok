// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from "bun:test"
import { eq } from "drizzle-orm"
import { nanoid } from "nanoid"
import { apps, projects, users } from "@ploydok/db"
import { makeTestDb, TEST_PG_URL } from "../../helpers/db-helpers"
import { deleteAppRow } from "../../../src/worker/handlers/delete-app"

if (!TEST_PG_URL)
  console.log("[delete-app.pg] PLOYDOK_TEST_PG_URL not set: skipping")

test.skipIf(!TEST_PG_URL)(
  "apps deleted at once hand the project networks to exactly one of them",
  async () => {
    const { db, cleanup } = await makeTestDb()
    const id = `delete-${nanoid(8).toLowerCase()}`
    const now = new Date()
    try {
      await db.insert(users).values({
        id, email: `${id}@example.test`, display_name: id, created_at: now, updated_at: now,
      })
      await db.insert(projects).values({ id, owner_id: id, name: id, slug: id, created_at: now })
      const ids = [1, 2, 3, 4].map((n) => `${id}-${n}`)
      await db.insert(apps).values(
        ids.map((app) => ({
          id: app, project_id: id, name: app, slug: app, created_at: now, updated_at: now,
        }))
      )

      const unused = await Promise.all(ids.map((app) => deleteAppRow(db, app)))

      expect(unused.filter(Boolean)).toEqual([id])
      expect(await db.select().from(apps).where(eq(apps.project_id, id))).toEqual([])
      expect(await deleteAppRow(db, ids[0]!)).toBeNull()
    } finally {
      await db.delete(users).where(eq(users.id, id))
      await cleanup()
    }
  }
)
