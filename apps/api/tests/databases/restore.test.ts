// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, mock } from "bun:test"
import { Readable } from "node:stream"
import type { Db } from "@ploydok/db"
import type { RestoreChunk } from "@ploydok/agent-proto"

const restoreDatabaseMock = mock(async (chunks: AsyncIterable<RestoreChunk>) => {
  for await (const _chunk of chunks) { /* consume the complete stream */ }
  return { ok: true }
})

mock.module("../../src/backups/storage", () => ({
  openBackupArtifact: async () => Readable.from([Buffer.alloc(10), Buffer.alloc(20)]),
  resolveBackupDestination: mock(() => { throw new Error("local test source") }),
  buildBackupFilename: () => "restore-test.dump",
  buildBackupLocation: () => "/tmp/restore-test.dump",
  deleteBackupArtifact: async () => {},
  writeBackupStream: async () => {},
}))

mock.module("../../src/logger", () => ({
  childLogger: () => ({
    child: () => ({
      info: () => {},
      warn: () => {},
      error: () => {},
    }),
    info: () => {},
    warn: () => {},
    error: () => {},
  }),
}))

mock.module("../../src/debug/singletons", () => ({
  getSharedAgent: () => ({ restoreDatabase: restoreDatabaseMock }),
}))

const actualS3 = await import("../../src/storage/s3")
mock.module("../../src/storage/s3", () => ({
  ...actualS3,
  createS3Client: mock(() => ({})),
  downloadStream: mock(async () => {
    throw new Error("download must not be reached")
  }),
}))

mock.module("../../src/secrets/crypto", () => ({
  decryptSecret: mock(async () => {
    throw new Error("secret decryption must not be reached")
  }),
}))

const { runRestore } = await import("../../src/databases/restore")

function makeSelectChain(result: unknown) {
  const chain: Record<string, unknown> = {
    from: () => chain,
    where: () => chain,
    limit: () => Promise.resolve(result),
    then: (onFulfilled: (value: unknown) => unknown) =>
      Promise.resolve(result).then(onFulfilled),
  }
  return chain
}

function buildDb(selectResults: unknown[]) {
  const db = {
    select: mock(() => makeSelectChain(selectResults.shift() ?? [])),
  }
  return { db: db as unknown as Db, select: db.select }
}

describe("runRestore ownership", () => {
  const localRows = (size: number | null) => [
    [{ id: "b", database_id: "db", status: "succeeded", location: "/sample", size_bytes: size }],
    [{ id: "db", container_id: "managed", kind: "postgres" }],
  ]

  it("counts emitted bytes and distinguishes the end of the source from database success", async () => {
    const { db } = buildDb(localRows(30))
    const onProgress = mock(() => {})
    restoreDatabaseMock.mockImplementationOnce(async (chunks) => {
      for await (const _chunk of chunks) { /* consume the complete stream */ }
      expect(onProgress).toHaveBeenLastCalledWith({ phase: "applying", bytes: 30, totalBytes: 30 })
      return { ok: false }
    })
    const result = await runRestore(db, { backupId: "b", databaseId: "db", onProgress })
    expect(result.ok).toBe(false)
    expect(onProgress).toHaveBeenCalledWith({ phase: "preparing", bytes: 0, totalBytes: 30 })
    expect(onProgress).toHaveBeenCalledWith({ phase: "transferring", bytes: 10, totalBytes: 30 })
  })

  it("allows unknown lengths and refuses a truncated transfer", async () => {
    const onProgress = mock(() => {})
    const input = { backupId: "b", databaseId: "db", onProgress }
    expect((await runRestore(buildDb(localRows(null)).db, input)).ok).toBe(true)
    expect(onProgress).toHaveBeenLastCalledWith({ phase: "applying", bytes: 30, totalBytes: null })
    await expect(runRestore(buildDb(localRows(31)).db, input)).rejects.toThrow("Incomplete restore stream")
  })

  it("rejects a backup belonging to another database before reading or restoring it", async () => {
    restoreDatabaseMock.mockClear()
    const { db, select } = buildDb([
      [
        {
          id: "backup-b",
          database_id: "db-b",
          status: "succeeded",
          location: "/path/that-must-not-be-read.dump",
        },
      ],
    ])

    await expect(
      runRestore(db, {
        backupId: "backup-b",
        databaseId: "db-a",
        ageIdentity: "AGE-PRIVATE-KEY-MUST-NOT-BE-USED",
      })
    ).rejects.toThrow("Backup backup-b does not belong to database db-a")

    expect(select).toHaveBeenCalledTimes(1)
    expect(restoreDatabaseMock).not.toHaveBeenCalled()
  })
})
