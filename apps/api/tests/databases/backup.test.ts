// SPDX-License-Identifier: AGPL-3.0-only
import { afterAll, describe, expect, it, mock } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import type { Db } from "@ploydok/db"

const root = await mkdtemp(path.join(tmpdir(), "ploydok-db-backup-"))
afterAll(() => rm(root, { recursive: true, force: true }))

const silent = { info: () => {}, warn: () => {}, error: () => {} }
mock.module("../../src/logger", () => ({
  childLogger: () => ({ ...silent, child: () => silent }),
}))
mock.module("../../src/env", () => ({ env: { PLOYDOK_LOCAL_STORAGE_DIR: root } }))

let dump: () => AsyncGenerator<{ data: Uint8Array }>
mock.module("../../src/debug/singletons", () => ({
  getSharedAgent: () => ({ dumpDatabase: () => dump() }),
}))

const { runBackupOnce } = await import("../../src/databases/backup")

function buildDb(kind = "postgres") {
  const config = {
    id: "config", database_id: "db", destination_kind: "local", destination_id: null,
    s3_prefix: null, age_recipient_public_key: null, retention_days: 7, enabled: true,
  }
  const results: unknown[][] = [
    [{ id: "db", kind, container_id: "container" }], [config], [config], [],
  ]
  const updates: Array<Record<string, unknown>> = []
  const chain = (rows: unknown[]) => {
    const query: Record<string, unknown> = {
      from: () => query,
      where: () => query,
      limit: async () => rows,
      then: (done: (value: unknown) => unknown) => Promise.resolve(rows).then(done),
    }
    return query
  }
  const db: Record<string, unknown> = {
    select: () => chain(results.shift() ?? []),
    execute: async () => [],
    transaction: async (run: (tx: unknown) => Promise<unknown>) => run(db),
    insert: () => ({ values: async () => {} }),
    update: () => ({
      set: (values: Record<string, unknown>) => ({
        where: async () => void updates.push(values),
      }),
    }),
  }
  return { db: db as unknown as Db, updates }
}

describe("runBackupOnce", () => {
  it.each([
    ["an empty dump", async function* () {}, "Empty database dump"],
    [
      "a dump that fails after some data",
      async function* () {
        yield { data: Buffer.from("partial") }
        throw new Error("dump command exited with code 1")
      },
      "dump command exited with code 1",
    ],
  ])("never records %s as a success", async (_name, source, error) => {
    dump = source as typeof dump
    const { db, updates } = buildDb()
    expect((await runBackupOnce(db, "db")).status).toBe("failed")
    expect(updates[0]).toMatchObject({ status: "failed", error, content_sha256: null })
  })

  it("records a complete dump with its size", async () => {
    dump = async function* () { yield { data: Buffer.from("complete") } }
    const { db, updates } = buildDb()
    expect(await runBackupOnce(db, "db")).toMatchObject({ status: "succeeded", sizeBytes: 8 })
    expect(updates[0]).toMatchObject({ status: "succeeded", error: null })
  })

  it.each(["mysql", "mariadb"] as const)(
    "dumps a managed %s database",
    async (kind) => {
      dump = async function* () { yield { data: Buffer.from("complete") } }
      const { db, updates } = buildDb(kind)
      expect(await runBackupOnce(db, "db")).toMatchObject({
        status: "succeeded",
        sizeBytes: 8,
      })
      expect(updates[0]).toMatchObject({ status: "succeeded", error: null })
    }
  )
})
