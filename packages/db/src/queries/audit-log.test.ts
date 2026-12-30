// SPDX-License-Identifier: AGPL-3.0-only
import { describe, it, expect, beforeAll, afterAll } from "bun:test"
import postgres from "postgres"
import { drizzle } from "drizzle-orm/postgres-js"
import { migrate } from "drizzle-orm/postgres-js/migrator"
import { join } from "node:path"
import { createHash } from "node:crypto"
import { createDb } from "../client"
import { asc, isNotNull } from "drizzle-orm"
import {
  apps,
  audit_log,
  databases,
  projects,
  services,
  users,
} from "../schema"
import { listAuditEventsForOrg } from "./audit"
import { insertAuditLog } from "./apps"
import {
  insertAuditEntry,
  insertAuditLogSigned,
  getAuditChainTail,
  getLatestAnchor,
  insertAuditAnchor,
} from "./audit-log"

const PG_URL = Bun.env["PLOYDOK_TEST_PG_URL"]
const MIGRATIONS_DIR = join(import.meta.dir, "../../migrations")

const skip = !PG_URL
if (skip) {
  console.log(
    "[audit-log.test] PLOYDOK_TEST_PG_URL not set — skipping Postgres tests"
  )
}

it("nothing but the chained writer inserts into audit_log", async () => {
  const root = join(import.meta.dir, "../../../..")
  const offenders: string[] = []
  for (const dir of ["packages/db/src", "apps/api/src"]) {
    for await (const file of new Bun.Glob("**/*.ts").scan(join(root, dir))) {
      if (file.endsWith(".test.ts") || file === "queries/audit-log.ts") continue
      const source = await Bun.file(join(root, dir, file)).text()
      if (
        /\.insert\(\s*(\w+\.)?audit_log\s*\)|insert\s+into\s+"?audit_log\b/i.test(
          source
        )
      ) {
        offenders.push(`${dir}/${file}: use insertAuditEntry()`)
      }
    }
  }
  expect(offenders).toEqual([])
})

describe.skipIf(skip)("audit-log queries", () => {
  const db = createDb(PG_URL!)
  let sql: ReturnType<typeof postgres>

  let userId: string

  beforeAll(async () => {
    sql = postgres(PG_URL!, { max: 1 })
    const migDb = drizzle(sql)
    await migrate(migDb, { migrationsFolder: MIGRATIONS_DIR })

    const now = new Date()
    userId = `audit-test-user-${Date.now()}`

    await db.insert(users).values({
      id: userId,
      email: `${userId}@test.local`,
      display_name: "Audit Test User",
      created_at: now,
      updated_at: now,
    })
  })

  afterAll(async () => {
    await sql.end()
  })

  it("insertAuditLogSigned with signFn that returns signature", async () => {
    const entry = {
      user_id: userId,
      action: "test.signed",
      target_type: "test",
      target_id: "test-1",
      metadata: { test: true },
      created_at: new Date(),
      org_id: "test-org-1",
    }

    const signFn = async () => ({
      signature: "abcd1234efgh5678ijkl9012mnop3456qrst7890uvwx1234yzab5678cdef",
      keyId: "key-test-1",
    })

    const result = await insertAuditLogSigned(db, entry, signFn)

    expect(result).not.toBeNull()
    expect(result!.signature).toBe(
      "abcd1234efgh5678ijkl9012mnop3456qrst7890uvwx1234yzab5678cdef"
    )
    expect(result!.key_id).toBe("key-test-1")
    expect(result!.hash).not.toBeNull()
    expect(result!.prev_hash).toBeNull() // First entry
  })

  it("lists events in the organization of their target when org_id is omitted", async () => {
    const now = new Date()
    const orgId = `audit-org-${Date.now()}`
    const id = (kind: string) => `${orgId}-${kind}`
    const owned = { project_id: orgId, created_at: now, updated_at: now }
    await db.insert(projects).values({
      id: orgId,
      owner_id: userId,
      name: "Audit org",
      slug: orgId,
      created_at: now,
    })
    await db
      .insert(apps)
      .values({ ...owned, id: id("app"), name: "App", slug: id("app") })
    await db.insert(databases).values({
      ...owned,
      id: id("db"),
      kind: "postgres",
      name: "Db",
      plan: "small",
      volume_name: id("db"),
    })
    await db.insert(services).values({
      ...owned,
      id: id("svc"),
      name: "Svc",
      slug: id("svc"),
      template_id: "test",
      compose_raw: "",
    })

    const write = (target_type: string, target_id: string, org_id?: null) =>
      insertAuditEntry(db, {
        user_id: userId,
        action: "orgtest",
        target_type,
        target_id,
        created_at: now,
        ...(org_id === null && { org_id }),
      })
    // Written in one burst, so they share a batch.
    await Promise.all([
      write("app", id("app")),
      write("secret", id("app")),
      write("database", id("db")),
      write("service", id("svc")),
      write("organization", orgId),
      write("app", id("app"), null),
      write("app", "no-such-app"),
      write("user", userId),
    ])
    await db.transaction((tx) =>
      insertAuditEntry(tx, {
        user_id: userId,
        action: "orgtest.tx",
        target_type: "app",
        target_id: id("app"),
        created_at: now,
      })
    )

    const { events } = await listAuditEventsForOrg(db, orgId)
    expect(events.map((e) => `${e.action}:${e.target_type}`).sort()).toEqual([
      "orgtest.tx:app",
      "orgtest:app",
      "orgtest:database",
      "orgtest:organization",
      "orgtest:secret",
      "orgtest:service",
    ])
  })

  it("insertAuditLogSigned with signFn that returns null (degraded mode)", async () => {
    const entry = {
      user_id: userId,
      action: "test.unsigned",
      target_type: "test",
      target_id: "test-2",
      metadata: { test: false },
      created_at: new Date(),
      org_id: "test-org-1",
    }

    const signFn = async () => null

    const result = await insertAuditLogSigned(db, entry, signFn)

    expect(result).not.toBeNull()
    expect(result!.signature).toBeNull()
    expect(result!.key_id).toBeNull()
    expect(result!.hash).not.toBeNull()
  })

  it("getLatestAnchor on empty table returns null", async () => {
    const result = await getLatestAnchor(db)
    expect(result).toBeNull()
  })

  it("insertAuditAnchor and getLatestAnchor roundtrip", async () => {
    const now = new Date()
    const anchor = await insertAuditAnchor(db, {
      headAuditId: 1,
      headHash: "abc123def456",
      signature: "anchor-sig-1234567890abcdefghijklmnopqrstuvwxyz1234567890",
      keyId: "anchor-key-1",
      signedAt: now,
    })

    expect(anchor.id).not.toBeNull()
    expect(anchor.head_audit_id).toBe(1)
    expect(anchor.head_hash).toBe("abc123def456")

    const retrieved = await getLatestAnchor(db)
    expect(retrieved).not.toBeNull()
    expect(retrieved!.id).toBe(anchor.id)
    expect(retrieved!.signature).toBe(
      "anchor-sig-1234567890abcdefghijklmnopqrstuvwxyz1234567890"
    )
    expect(retrieved!.key_id).toBe("anchor-key-1")
  })

  it("canonical payload format is exactly as specified", async () => {
    const entry = {
      user_id: userId,
      action: "test.canonical",
      target_type: "test-type",
      target_id: "test-id-123",
      metadata: { key: "value" },
      created_at: new Date("2026-04-28T10:30:00Z"),
      org_id: "test-org-1",
    }

    let capturedCanonical: Uint8Array | null = null
    const signFn = async (canonical: Uint8Array) => {
      capturedCanonical = canonical
      return {
        signature: "test-sig",
        keyId: "test-key",
      }
    }

    await insertAuditLogSigned(db, entry, signFn)

    expect(capturedCanonical).not.toBeNull()
    const canonicalStr = new TextDecoder().decode(capturedCanonical!)

    // Verify the canonical format matches v1 format
    const lines = canonicalStr.split("\n")
    expect(lines[0]).toBe("v1")
    expect(lines[1]).toMatch(/^\d+$/) // id is numeric
    expect(lines[2]).toMatch(/^\d{4}-\d{2}-\d{2}T/) // ISO timestamp
    expect(lines[3]).toBe(userId) // user_id
    expect(lines[4]).toBe("test.canonical") // action
    expect(lines[5]).toBe("test-type") // target_type
    expect(lines[6]).toBe("test-id-123") // target_id
    expect(lines[7]).toMatch(/^[a-f0-9]{64}$/) // sha256 metadata hash
    // prev_hash is "-" only for the very first chain entry; earlier tests in
    // this file already extended the chain.
    expect(lines[8]).toMatch(/^(-|[a-f0-9]{64})$/)
    expect(lines[9]).toMatch(/^[a-f0-9]{64}$/) // hash
  })

  const entry = (action: string, user_id: string = userId) => ({
    user_id,
    action,
    target_type: "test",
    target_id: "chain",
    metadata: JSON.stringify({ action }),
    created_at: new Date(),
  })

  async function expectUnbrokenChain() {
    const rows = await db
      .select()
      .from(audit_log)
      .where(isNotNull(audit_log.hash))
      .orderBy(asc(audit_log.id))
    let prev: string | null = null
    for (const row of rows) {
      expect(row.prev_hash).toBe(prev)
      expect(row.hash).toBe(
        createHash("sha256")
          .update(
            `${prev ?? ""}${row.action}|${row.target_type}|${row.target_id}|${row.metadata}`
          )
          .digest("hex")
      )
      prev = row.hash
    }
    return rows
  }

  it("parallel writers from several pools and transactions give one chain", async () => {
    const otherDb = createDb(PG_URL!)
    const writes = Array.from({ length: 200 }, (_, i) => {
      const e = entry(`chain.parallel.${i}`)
      if (i % 4 === 0) return insertAuditEntry(otherDb, e)
      if (i % 4 === 1) {
        return otherDb.transaction((tx) => insertAuditEntry(tx, e))
      }
      if (i % 4 === 2) return insertAuditLog(db, e)
      return insertAuditLogSigned(db, e, async () => null)
    })
    await Promise.all(writes)

    const rows = await expectUnbrokenChain()
    expect(
      rows.filter((row) => row.action.startsWith("chain.parallel."))
    ).toHaveLength(200)
  })

  it("resumes the chain after rows written without a hash", async () => {
    const before = await insertAuditEntry(db, entry("chain.before"))
    await db.insert(audit_log).values(entry("chain.legacy"))
    const after = await insertAuditEntry(db, entry("chain.after"))
    expect(after.prev_hash).toBe(before.hash)
    await expectUnbrokenChain()
  })

  it("rolls back with the caller's transaction", async () => {
    await expect(
      db.transaction(async (tx) => {
        await insertAuditEntry(tx, entry("chain.rolledback"))
        throw new Error("abort")
      })
    ).rejects.toThrow("abort")
    const rows = await expectUnbrokenChain()
    expect(rows.some((row) => row.action === "chain.rolledback")).toBe(false)
  })

  it("rejects only the invalid entry of a burst", async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, (_, i) =>
        insertAuditEntry(
          db,
          entry(`chain.burst.${i}`, i === 10 ? "no-such-user" : userId)
        )
      )
    )
    expect(results.map((r) => r.status === "rejected")).toEqual(
      Array.from({ length: 20 }, (_, i) => i === 10)
    )
    await expectUnbrokenChain()
  })

  it("does not hold the chain lock while the signer runs", async () => {
    let release = () => {}
    const blocked = new Promise<void>((resolve) => (release = resolve))
    const signed = insertAuditLogSigned(db, entry("chain.slow"), async () => {
      await blocked
      return { signature: "late", keyId: "key" }
    })
    // Would hang until the test times out if the signer held the lock.
    await insertAuditEntry(createDb(PG_URL!), entry("chain.meanwhile"))
    release()
    expect((await signed)?.signature).toBe("late")
  })
})
