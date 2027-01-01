// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, describe, expect, it, mock, test } from "bun:test"
import { Hono } from "hono"
import {
  app_volumes,
  apps,
  backups,
  createDb,
  databases,
  memberships,
  projects,
  users,
  volume_backups,
  audit_log,
  type Db,
} from "@ploydok/db"
import { eq } from "drizzle-orm"
import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises"
import { createHash } from "node:crypto"
import { tmpdir } from "node:os"
import path from "node:path"
import { nanoid } from "nanoid"

const testPgUrl = Bun.env.PLOYDOK_TEST_PG_URL ?? Bun.env.DATABASE_URL

const hasRoleMock = mock(async () => true)

mock.module("@ploydok/db/queries", () => ({
  getAppForUser: mock(async () => ({
    id: "app-1",
    project_id: "proj-1",
    name: "demo-app",
  })),
  hasRole: hasRoleMock,
  insertAuditEntry: async (
    db: { insert: (table: unknown) => { values: (row: unknown) => unknown } },
    entry: unknown
  ) => db.insert(audit_log).values(entry),
  getMembership: mock(async () => null),
  listEventWebhooks: mock(async () => []),
  getEventWebhook: mock(async () => null),
  createEventWebhook: mock(async () => null),
  updateEventWebhook: mock(async () => null),
  deleteEventWebhook: mock(async () => false),
}))

mock.module("../../src/auth/second-factor", () => ({
  requireTotpVerified: () => async (_c: unknown, next: () => Promise<void>) =>
    next(),
}))

mock.module("../../src/logger", () => ({
  childLogger: () => ({
    info: () => {},
    warn: () => {},
    error: () => {},
  }),
}))

// Route tests must never construct a real BullMQ queue or connect to Redis.
mock.module("bullmq", () => ({
  Queue: class {
    constructor(..._args: unknown[]) {}
  },
}))

const runRestoreMock = mock(async () => ({ ok: true as const }))
mock.module("../../src/databases/restore", () => ({ runRestore: runRestoreMock }))

const runBackupOnceMock = mock(async () => ({
  backupId: "backup-now-1",
  status: "succeeded" as const,
  sizeBytes: 8,
  location: "/tmp/backup-now.dump",
}))
mock.module("../../src/databases/backup", () => ({
  BACKUP_DATABASE_KINDS: ["postgres", "mysql", "mariadb", "redis", "mongo"],
  databaseKindSupportsBackup: (kind: string) =>
    ["postgres", "mysql", "mariadb", "redis", "mongo"].includes(kind),
  runBackupOnce: runBackupOnceMock,
}))

const { createBackupsRouter } = await import("../../src/routes/backups")
const { eventBus } = await import("../../src/worker/event-bus")

const fakeUser = {
  id: "user-1",
  email: "user@example.com",
  display_name: "User",
  session_id: "sess-1",
}

function makeChain(results: unknown[]) {
  const result = results.shift() ?? []
  const chain: Record<string, unknown> = {
    from: () => chain,
    innerJoin: () => chain,
    leftJoin: () => chain,
    where: () => chain,
    orderBy: () => chain,
    for: () => chain,
    limit: () => Promise.resolve(result),
    then: (onFulfilled: (value: unknown) => unknown) =>
      Promise.resolve(result).then(onFulfilled),
  }
  return chain
}

const tempDirs: string[] = []

afterEach(async () => {
  hasRoleMock.mockImplementation(async () => true)
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))
  )
})

function buildDb(selectResults: unknown[]) {
  const inserts: unknown[] = []
  const updates: unknown[] = []
  const deletes: unknown[] = []

  const db: Record<string, unknown> = {
    select: mock(() => makeChain(selectResults)),
    execute: mock(async () => []),
    transaction: mock(async (callback: (tx: unknown) => Promise<unknown>) =>
      callback(db)
    ),
    insert: mock((table: unknown) => ({
      values: mock(async (values: unknown) => {
        inserts.push({ table, values })
      }),
    })),
    update: mock((table: unknown) => ({
      set: mock((values: unknown) => ({
        where: mock(async () => {
          updates.push({ table, values })
        }),
      })),
    })),
    delete: mock((table: unknown) => ({
      where: mock(async () => {
        deletes.push(table)
      }),
    })),
  }

  return { db: db as unknown as Db, inserts, updates, deletes }
}

function wrapRouter(
  db: Db,
  user: typeof fakeUser & { token_scopes?: string[] } = fakeUser
) {
  const app = new Hono()
  app.use("*", async (c, next) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(c as any).set("user", user)
    await next()
  })
  app.route("/", createBackupsRouter(db))
  return app
}

function req(method: string, path: string, body?: unknown) {
  return new Request(`http://localhost${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  })
}

describe("volume backup routes", () => {
  it("lists app volume backups for an authorized member", async () => {
    const volumeRow = {
      id: "vol-1",
      app_id: "app-1",
      name: "data",
      mount_path: "/data",
      size_limit_bytes: null,
      created_at: new Date("2026-04-28T09:00:00.000Z"),
    }
    const backupRow = {
      id: "bkp-1",
      app_id: "app-1",
      volume_id: "vol-1",
      config_id: "cfg-1",
      destination_kind: "local",
      location: "/tmp/backup.tar",
      size_bytes: 42,
      age_encrypted: false,
      status: "succeeded",
      error: null,
      started_at: new Date("2026-04-28T10:00:00.000Z"),
      finished_at: new Date("2026-04-28T10:01:00.000Z"),
    }
    const { db } = buildDb([[volumeRow], [backupRow]])

    const res = await wrapRouter(db).fetch(
      req("GET", "/apps/app-1/volumes/vol-1/backups")
    )

    expect(res.status).toBe(200)
    const data = (await res.json()) as {
      backups: Array<{
        id: string
        appId: string
        volumeId: string
        configId: string
        destinationKind: string
        location: string
        sizeBytes: number
        ageEncrypted: boolean
        status: string
        error: string | null
        startedAt: string
        finishedAt: string
      }>
    }
    expect(data.backups).toEqual([
      {
        id: "bkp-1",
        appId: "app-1",
        volumeId: "vol-1",
        configId: "cfg-1",
        destinationKind: "local",
        location: "/tmp/backup.tar",
        sizeBytes: 42,
        ageEncrypted: false,
        status: "succeeded",
        error: null,
        startedAt: "2026-04-28T10:00:00.000Z",
        finishedAt: "2026-04-28T10:01:00.000Z",
      },
    ])
  })

  it("creates a volume backup config with the same shape as database backups", async () => {
    const volumeRow = {
      id: "vol-1",
      app_id: "app-1",
      name: "data",
      mount_path: "/data",
      size_limit_bytes: null,
      created_at: new Date("2026-04-28T09:00:00.000Z"),
    }
    const createdRow = {
      id: "cfg-created",
      app_id: "app-1",
      volume_id: "vol-1",
      destination_kind: "local",
      s3_endpoint: null,
      s3_bucket: null,
      s3_prefix: null,
      s3_region: null,
      s3_credentials_secret_id: null,
      schedule_cron: "0 3 * * *",
      retention_days: 14,
      age_recipient_public_key: null,
      enabled: true,
      last_run_at: null,
      last_error: null,
      created_at: new Date("2026-04-28T10:00:00.000Z"),
    }
    const { db, inserts } = buildDb([
      [volumeRow],
      [{ projectId: "proj-1" }],
      [],
      [createdRow],
    ])

    const res = await wrapRouter(db).fetch(
      req("PUT", "/apps/app-1/volumes/vol-1/backup-config", {
        retentionDays: 14,
      })
    )

    expect(res.status).toBe(201)
    expect(inserts).toHaveLength(1)
    const payload = inserts[0] as {
      values: { app_id: string; volume_id: string; retention_days: number }
    }
    expect(payload.values.app_id).toBe("app-1")
    expect(payload.values.volume_id).toBe("vol-1")
    expect(payload.values.retention_days).toBe(14)

    const data = (await res.json()) as {
      config: { appId: string; volumeId: string; retentionDays: number }
    }
    expect(data.config.appId).toBe("app-1")
    expect(data.config.volumeId).toBe("vol-1")
    expect(data.config.retentionDays).toBe(14)
  })

  it("requires apps:write scope to mutate backup configuration with a PAT", async () => {
    const { db, inserts } = buildDb([])

    const res = await wrapRouter(db, {
      ...fakeUser,
      token_scopes: ["apps:read"],
    }).fetch(
      req("PUT", "/apps/app-1/volumes/vol-1/backup-config", {
        retentionDays: 14,
      })
    )

    expect(res.status).toBe(403)
    expect(inserts).toHaveLength(0)
    const body = (await res.json()) as { error: { code: string } }
    expect(body.error.code).toBe("FORBIDDEN")
  })
})

describe("shared destinations in backup config routes", () => {
  it("rejects a database destination owned by another workspace", async () => {
    const { db, inserts } = buildDb([
      [{ db: { id: "db-1", project_id: "proj-1" } }],
      [],
    ])

    const res = await wrapRouter(db).fetch(
      req("PUT", "/databases/db-1/backup-config", {
        destinationId: "foreign-destination",
      })
    )

    expect(res.status).toBe(404)
    expect(inserts).toHaveLength(0)
  })

  it("rejects a link-local inline endpoint before writing a backup config", async () => {
    const { db, inserts, updates } = buildDb([
      [{ db: { id: "db-1", project_id: "proj-1" } }],
    ])

    const res = await wrapRouter(db).fetch(
      req("PUT", "/databases/db-1/backup-config", {
        destinationKind: "s3",
        s3Endpoint: "http://169.254.169.254",
      })
    )

    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({
      error: { code: "VALIDATION_ERROR" },
    })
    expect(inserts).toHaveLength(0)
    expect(updates).toHaveLength(0)
  })

  it("rejects a volume destination owned by another workspace", async () => {
    const volumeRow = {
      id: "vol-1",
      app_id: "app-1",
      name: "data",
      mount_path: "/data",
      size_limit_bytes: null,
      created_at: new Date("2026-04-28T09:00:00.000Z"),
    }
    const { db, inserts } = buildDb([
      [volumeRow],
      [{ projectId: "proj-1" }],
      [],
    ])

    const res = await wrapRouter(db).fetch(
      req("PUT", "/apps/app-1/volumes/vol-1/backup-config", {
        destinationId: "foreign-destination",
      })
    )

    expect(res.status).toBe(404)
    expect(inserts).toHaveLength(0)
  })

  it("stores the selected database destination id while retaining its config prefix", async () => {
    const destination = {
      id: "destination-1",
      org_id: "proj-1",
      kind: "s3",
    }
    const created = {
      id: "cfg-created",
      database_id: "db-1",
      destination_id: "destination-1",
      destination_kind: "s3",
      s3_prefix: "database/tenant-a",
      schedule_cron: "0 3 * * *",
      retention_days: 7,
      age_recipient_public_key: null,
      enabled: true,
      last_run_at: null,
      last_error: null,
      created_at: new Date("2026-04-28T10:00:00.000Z"),
    }
    const { db, inserts } = buildDb([
      [{ db: { id: "db-1", project_id: "proj-1" } }],
      [destination],
      [],
      [created],
    ])

    const res = await wrapRouter(db).fetch(
      req("PUT", "/databases/db-1/backup-config", {
        destinationId: "destination-1",
        s3Prefix: "database/tenant-a",
      })
    )

    expect(res.status).toBe(201)
    expect(inserts[0]).toMatchObject({
      values: expect.objectContaining({
        destination_id: "destination-1",
        destination_kind: "s3",
        s3_prefix: "database/tenant-a",
        s3_endpoint: null,
        s3_bucket: null,
        s3_region: null,
        s3_credentials_secret_id: null,
      }),
    })
  })

  it("stores the selected volume destination id while retaining its config prefix", async () => {
    const volumeRow = {
      id: "vol-1",
      app_id: "app-1",
      name: "data",
      mount_path: "/data",
      size_limit_bytes: null,
      created_at: new Date("2026-04-28T09:00:00.000Z"),
    }
    const destination = {
      id: "destination-1",
      org_id: "proj-1",
      kind: "s3",
    }
    const created = {
      id: "volume-cfg-created",
      app_id: "app-1",
      volume_id: "vol-1",
      destination_id: "destination-1",
      destination_kind: "s3",
      s3_prefix: "volume/tenant-a",
      schedule_cron: "0 3 * * *",
      retention_days: 7,
      age_recipient_public_key: null,
      enabled: true,
      last_run_at: null,
      last_error: null,
      created_at: new Date("2026-04-28T10:00:00.000Z"),
    }
    const { db, inserts } = buildDb([
      [volumeRow],
      [{ projectId: "proj-1" }],
      [destination],
      [],
      [created],
    ])

    const res = await wrapRouter(db).fetch(
      req("PUT", "/apps/app-1/volumes/vol-1/backup-config", {
        destinationId: "destination-1",
        s3Prefix: "volume/tenant-a",
      })
    )

    expect(res.status).toBe(201)
    expect(inserts[0]).toMatchObject({
      values: expect.objectContaining({
        destination_id: "destination-1",
        destination_kind: "s3",
        s3_prefix: "volume/tenant-a",
        s3_endpoint: null,
        s3_bucket: null,
        s3_region: null,
        s3_credentials_secret_id: null,
      }),
    })
  })

  it("refuses switching a database destination while backup rows still reference the config", async () => {
    const existing = {
      id: "db-config-1",
      database_id: "db-1",
      destination_id: "destination-old",
      destination_kind: "s3" as const,
      s3_endpoint: null,
      s3_bucket: null,
      s3_prefix: "database",
      s3_region: null,
      s3_credentials_secret_id: null,
    }
    const { db, updates } = buildDb([
      [{ db: { id: "db-1", project_id: "proj-1" } }],
      [{ id: "destination-new", org_id: "proj-1", kind: "s3" }],
      [existing],
      [existing],
      [{ id: "backup-1" }],
    ])

    const res = await wrapRouter(db).fetch(
      req("PUT", "/databases/db-1/backup-config", {
        destinationId: "destination-new",
      })
    )

    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({
      error: { code: "BACKUP_CONFIG_IN_USE" },
    })
    expect(updates).toHaveLength(0)
  })

  it("rechecks a destination id under lock before updating a concurrently switched config", async () => {
    const initiallySelected = {
      id: "db-config-1",
      database_id: "db-1",
      destination_id: "destination-old",
      destination_kind: "s3" as const,
      s3_endpoint: null,
      s3_bucket: null,
      s3_prefix: "database",
      s3_region: null,
      s3_credentials_secret_id: null,
    }
    const concurrentlySwitched = {
      ...initiallySelected,
      destination_id: "destination-new",
    }
    const { db, updates } = buildDb([
      [{ db: { id: "db-1", project_id: "proj-1" } }],
      [{ id: "destination-old", org_id: "proj-1", kind: "s3" }],
      [initiallySelected],
      [concurrentlySwitched],
      [{ id: "backup-1" }],
    ])

    const res = await wrapRouter(db).fetch(
      req("PUT", "/databases/db-1/backup-config", {
        destinationId: "destination-old",
      })
    )

    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({
      error: { code: "BACKUP_CONFIG_IN_USE" },
    })
    expect(updates).toHaveLength(0)
  })

  it("applies the same guard when linking an inline volume config", async () => {
    const volumeRow = {
      id: "vol-1",
      app_id: "app-1",
      name: "data",
      mount_path: "/data",
      size_limit_bytes: null,
      created_at: new Date("2026-04-28T09:00:00.000Z"),
    }
    const existing = {
      id: "volume-config-1",
      app_id: "app-1",
      volume_id: "vol-1",
      destination_id: null,
      destination_kind: "s3" as const,
      s3_endpoint: "https://old.example.test",
      s3_bucket: "old-bucket",
      s3_prefix: "volume",
      s3_region: "auto",
      s3_credentials_secret_id: "old-secret",
    }
    const { db, updates } = buildDb([
      [volumeRow],
      [{ projectId: "proj-1" }],
      [{ id: "destination-new", org_id: "proj-1", kind: "s3" }],
      [existing],
      [existing],
      [{ id: "volume-backup-1" }],
    ])

    const res = await wrapRouter(db).fetch(
      req("PUT", "/apps/app-1/volumes/vol-1/backup-config", {
        destinationId: "destination-new",
      })
    )

    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({
      error: { code: "BACKUP_CONFIG_IN_USE" },
    })
    expect(updates).toHaveLength(0)
  })
})

describe("backup inventory route", () => {
  it("lists present database and volume artifacts with age and destination size", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ploydok-backup-inventory-"))
    tempDirs.push(dir)
    const databaseLocation = path.join(dir, "database.dump")
    const volumeLocation = path.join(dir, "volume.tar")
    const missingLocation = path.join(dir, "missing.dump")
    const artifactDate = new Date(Date.now() - 90_000)
    await writeFile(databaseLocation, "database backup")
    await writeFile(volumeLocation, "volume backup")
    await utimes(databaseLocation, artifactDate, artifactDate)
    await utimes(volumeLocation, artifactDate, artifactDate)

    const databaseStartedAt = new Date("2026-04-28T10:00:00.000Z")
    const volumeStartedAt = new Date("2026-04-28T09:00:00.000Z")
    const { db } = buildDb([
      [
        {
          backup: {
            id: "inventory-db-1",
            database_id: "db-1",
            config_id: "db-config-1",
            destination_kind: "local",
            location: databaseLocation,
            size_bytes: 1,
            age_encrypted: false,
            status: "succeeded",
            error: null,
            started_at: databaseStartedAt,
            finished_at: databaseStartedAt,
          },
          database: { id: "db-1", name: "primary" },
          config: null,
          project: { id: "project-1" },
        },
        {
          backup: {
            id: "inventory-missing",
            database_id: "db-1",
            config_id: "db-config-2",
            destination_kind: "local",
            location: missingLocation,
            size_bytes: 999,
            age_encrypted: false,
            status: "succeeded",
            error: null,
            started_at: databaseStartedAt,
            finished_at: databaseStartedAt,
          },
          database: { id: "db-1", name: "primary" },
          config: null,
          project: { id: "project-1" },
        },
      ],
      [
        {
          backup: {
            id: "inventory-volume-1",
            app_id: "app-1",
            volume_id: "vol-1",
            config_id: "volume-config-1",
            destination_kind: "local",
            location: volumeLocation,
            size_bytes: 1,
            age_encrypted: false,
            status: "succeeded",
            error: null,
            started_at: volumeStartedAt,
            finished_at: volumeStartedAt,
          },
          app: { id: "app-1", name: "demo-app" },
          volume: { id: "vol-1", name: "data" },
          config: null,
          project: { id: "project-1" },
        },
      ],
    ])

    const res = await wrapRouter(db).fetch(req("GET", "/backups/inventory"))

    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      backups: Array<{
        id: string
        kind: string
        present: boolean | null
        probeError?: string
        sizeBytes: number | null
        ageSeconds: number | null
        databaseId: string | null
        volumeId: string | null
      }>
    }
    expect(body.backups).toHaveLength(3)
    expect(body.backups.map((backup) => backup.id).sort()).toEqual([
      "inventory-db-1",
      "inventory-missing",
      "inventory-volume-1",
    ])
    expect(body.backups).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "inventory-db-1",
          kind: "database",
          present: true,
          sizeBytes: Buffer.byteLength("database backup"),
          databaseId: "db-1",
          volumeId: null,
        }),
        expect.objectContaining({
          id: "inventory-volume-1",
          kind: "volume",
          present: true,
          sizeBytes: Buffer.byteLength("volume backup"),
          databaseId: null,
          volumeId: "vol-1",
        }),
      ])
    )
    expect(
      body.backups
        .filter((backup) => backup.present)
        .every((backup) => (backup.ageSeconds ?? 0) >= 60)
    ).toBe(true)
    expect(body.backups).toContainEqual(
      expect.objectContaining({
        id: "inventory-missing",
        present: false,
        sizeBytes: null,
        ageSeconds: null,
      })
    )
  })

  it("filters inventory queries by the token scopes that were granted", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ploydok-backup-inventory-"))
    tempDirs.push(dir)
    const location = path.join(dir, "volume.tar")
    await writeFile(location, "volume backup")

    const { db } = buildDb([
      [
        {
          backup: {
            id: "inventory-volume-scoped",
            app_id: "app-1",
            volume_id: "vol-1",
            config_id: "volume-config-1",
            destination_kind: "local",
            location,
            status: "succeeded",
            started_at: new Date("2026-04-28T09:00:00.000Z"),
            finished_at: new Date("2026-04-28T09:00:00.000Z"),
          },
          app: { id: "app-1", name: "demo-app" },
          volume: { id: "vol-1", name: "data" },
          config: null,
          project: { id: "project-1" },
        },
      ],
    ])

    const res = await wrapRouter(db, {
      ...fakeUser,
      token_scopes: ["apps:read"],
    }).fetch(req("GET", "/backups/inventory"))

    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      backups: Array<{ id: string; kind: string }>
    }
    expect(body.backups).toEqual([
      expect.objectContaining({
        id: "inventory-volume-scoped",
        kind: "volume",
      }),
    ])
  })

  it("keeps healthy inventory rows when another destination probe fails", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ploydok-backup-inventory-"))
    tempDirs.push(dir)
    const location = path.join(dir, "available.dump")
    await writeFile(location, "available backup")

    const { db } = buildDb([
      [
        {
          backup: {
            id: "inventory-available",
            database_id: "db-1",
            config_id: "local-config",
            destination_kind: "local",
            location,
            status: "succeeded",
            started_at: new Date("2026-10-15T10:00:00.000Z"),
            finished_at: new Date("2026-10-15T10:01:00.000Z"),
          },
          database: { id: "db-1", name: "primary" },
          config: null,
          project: { id: "project-1" },
        },
        {
          backup: {
            id: "inventory-unavailable",
            database_id: "db-1",
            config_id: "s3-config",
            destination_kind: "s3",
            location: "s3://missing-bucket/backup.dump",
            status: "succeeded",
            started_at: new Date("2026-10-15T09:00:00.000Z"),
            finished_at: new Date("2026-10-15T09:01:00.000Z"),
          },
          database: { id: "db-1", name: "primary" },
          config: null,
          project: { id: "project-1" },
        },
      ],
      [],
    ])

    const res = await wrapRouter(db).fetch(req("GET", "/backups/inventory"))

    expect(res.status).toBe(200)
    const body = (await res.json()) as { backups: Array<{ id: string }> }
    expect(body.backups.map((backup) => backup.id).sort()).toEqual([
      "inventory-available",
      "inventory-unavailable",
    ])
    expect(body.backups).toContainEqual(
      expect.objectContaining({
        id: "inventory-available",
        present: true,
      })
    )
    expect(body.backups).toContainEqual(
      expect.objectContaining({
        id: "inventory-unavailable",
        present: null,
        probeError: "unreachable",
        sizeBytes: null,
        ageSeconds: null,
      })
    )
  })

  it("reuses a successful destination probe within the 60-second cache window", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ploydok-backup-inventory-"))
    tempDirs.push(dir)
    const location = path.join(dir, "cached.dump")
    await writeFile(location, "cached backup")

    const row = {
      backup: {
        id: "inventory-cache-hit",
        database_id: "db-1",
        config_id: "local-config",
        destination_kind: "local",
        location,
        status: "succeeded",
        started_at: new Date("2026-10-15T10:00:00.000Z"),
        finished_at: new Date("2026-10-15T10:01:00.000Z"),
      },
      database: { id: "db-1", name: "primary" },
      config: null,
      project: { id: "project-1" },
    }
    const db = {
      select: mock(() => makeChain([[row], []])),
    } as unknown as Db

    const first = await wrapRouter(db).fetch(req("GET", "/backups/inventory"))
    expect(first.status).toBe(200)
    expect(
      ((await first.json()) as { backups: Array<{ present: boolean }> })
        .backups[0]?.present
    ).toBe(true)

    await rm(location)
    const second = await wrapRouter(db).fetch(req("GET", "/backups/inventory"))
    expect(second.status).toBe(200)
    expect(
      ((await second.json()) as { backups: Array<{ present: boolean }> })
        .backups[0]?.present
    ).toBe(true)
  })

  test.skipIf(!testPgUrl)(
    "isolates inventory to projects where the current user is an accepted member",
    async () => {
      const db = createDb(testPgUrl!)
      const dir = await mkdtemp(
        path.join(tmpdir(), "ploydok-backup-inventory-")
      )
      tempDirs.push(dir)
      const suffix = nanoid(8)
      const now = new Date()
      const userA = `inventory-user-a-${suffix}`
      const userB = `inventory-user-b-${suffix}`
      const projectA = `inventory-project-a-${suffix}`
      const projectB = `inventory-project-b-${suffix}`
      const databaseA = `inventory-database-a-${suffix}`
      const databaseB = `inventory-database-b-${suffix}`
      const appA = `inventory-app-a-${suffix}`
      const appB = `inventory-app-b-${suffix}`
      const volumeA = `inventory-volume-a-${suffix}`
      const volumeB = `inventory-volume-b-${suffix}`

      const createArtifact = async (name: string, contents: string) => {
        const location = path.join(dir, name)
        await writeFile(location, contents)
        return location
      }

      try {
        await db.insert(users).values([
          {
            id: userA,
            email: `${userA}@example.test`,
            display_name: "Inventory user A",
            created_at: now,
            updated_at: now,
            recovery_token_hash: null,
            recovery_expires_at: null,
          },
          {
            id: userB,
            email: `${userB}@example.test`,
            display_name: "Inventory user B",
            created_at: now,
            updated_at: now,
            recovery_token_hash: null,
            recovery_expires_at: null,
          },
        ])
        await db.insert(projects).values([
          {
            id: projectA,
            owner_id: userA,
            name: "Inventory project A",
            slug: `inventory-a-${suffix}`,
            created_at: now,
          },
          {
            id: projectB,
            owner_id: userB,
            name: "Inventory project B",
            slug: `inventory-b-${suffix}`,
            created_at: now,
          },
        ])
        await db.insert(memberships).values({
          id: `inventory-membership-${suffix}`,
          org_id: projectA,
          user_id: userA,
          role: "owner",
          invited_at: now,
          accepted_at: now,
        })
        await db.insert(databases).values([
          {
            id: databaseA,
            project_id: projectA,
            kind: "postgres",
            version: "16",
            name: "Visible database",
            plan: "small",
            management_mode: "managed",
            volume_name: `db-volume-a-${suffix}`,
            container_id: `db-container-a-${suffix}`,
            status: "running",
            health_status: "healthy",
            created_at: now,
          },
          {
            id: databaseB,
            project_id: projectB,
            kind: "postgres",
            version: "16",
            name: "Hidden database",
            plan: "small",
            management_mode: "managed",
            volume_name: `db-volume-b-${suffix}`,
            container_id: `db-container-b-${suffix}`,
            status: "running",
            health_status: "healthy",
            created_at: now,
          },
        ])
        await db.insert(apps).values([
          {
            id: appA,
            project_id: projectA,
            name: "Visible app",
            slug: `inventory-app-a-${suffix}`,
            created_at: now,
            updated_at: now,
          },
          {
            id: appB,
            project_id: projectB,
            name: "Hidden app",
            slug: `inventory-app-b-${suffix}`,
            created_at: now,
            updated_at: now,
          },
        ])
        await db.insert(app_volumes).values([
          {
            id: volumeA,
            app_id: appA,
            name: "data",
            mount_path: "/data",
            created_at: now,
          },
          {
            id: volumeB,
            app_id: appB,
            name: "data",
            mount_path: "/data",
            created_at: now,
          },
        ])

        const [
          databaseLocationA,
          databaseLocationB,
          volumeLocationA,
          volumeLocationB,
        ] = await Promise.all([
          createArtifact("database-a.dump", "visible database"),
          createArtifact("database-b.dump", "hidden database"),
          createArtifact("volume-a.tar", "visible volume"),
          createArtifact("volume-b.tar", "hidden volume"),
        ])
        await db.insert(backups).values([
          {
            id: `inventory-backup-database-a-${suffix}`,
            database_id: databaseA,
            config_id: null,
            destination_kind: "local",
            location: databaseLocationA,
            status: "succeeded",
            started_at: now,
            finished_at: now,
          },
          {
            id: `inventory-backup-database-b-${suffix}`,
            database_id: databaseB,
            config_id: null,
            destination_kind: "local",
            location: databaseLocationB,
            status: "succeeded",
            started_at: now,
            finished_at: now,
          },
        ])
        await db.insert(volume_backups).values([
          {
            id: `inventory-backup-volume-a-${suffix}`,
            app_id: appA,
            volume_id: volumeA,
            config_id: null,
            destination_kind: "local",
            location: volumeLocationA,
            status: "succeeded",
            started_at: now,
            finished_at: now,
          },
          {
            id: `inventory-backup-volume-b-${suffix}`,
            app_id: appB,
            volume_id: volumeB,
            config_id: null,
            destination_kind: "local",
            location: volumeLocationB,
            status: "succeeded",
            started_at: now,
            finished_at: now,
          },
        ])

        const res = await wrapRouter(db, {
          ...fakeUser,
          id: userA,
        }).fetch(req("GET", "/backups/inventory"))

        expect(res.status).toBe(200)
        const body = (await res.json()) as {
          backups: Array<{ id: string; resourceName: string }>
        }
        expect(body.backups.map((backup) => backup.id).sort()).toEqual([
          `inventory-backup-database-a-${suffix}`,
          `inventory-backup-volume-a-${suffix}`,
        ])
        expect(body.backups.map((backup) => backup.resourceName)).not.toContain(
          "Hidden database"
        )
        expect(body.backups.map((backup) => backup.resourceName)).not.toContain(
          "Hidden app:data"
        )

        const scopedRouter = wrapRouter(db, { ...fakeUser, id: userA })
        const databaseOnly = await scopedRouter.fetch(
          req("GET", `/backups/inventory?kind=database&resourceId=${databaseA}`)
        )
        expect(
          (
            (await databaseOnly.json()) as { backups: Array<{ id: string }> }
          ).backups.map((backup: { id: string }) => backup.id)
        ).toEqual([`inventory-backup-database-a-${suffix}`])
        const volumeOnly = await scopedRouter.fetch(
          req(
            "GET",
            `/backups/inventory?kind=volume&resourceId=${volumeA}&appId=${appA}`
          )
        )
        expect(
          (
            (await volumeOnly.json()) as { backups: Array<{ id: string }> }
          ).backups.map((backup: { id: string }) => backup.id)
        ).toEqual([`inventory-backup-volume-a-${suffix}`])
        const mismatchedApp = await scopedRouter.fetch(
          req(
            "GET",
            `/backups/inventory?kind=volume&resourceId=${volumeA}&appId=${appB}`
          )
        )
        expect(
          ((await mismatchedApp.json()) as { backups: unknown[] }).backups
        ).toEqual([])
      } finally {
        await db.delete(projects).where(eq(projects.id, projectA))
        await db.delete(projects).where(eq(projects.id, projectB))
        await db.delete(users).where(eq(users.id, userA))
        await db.delete(users).where(eq(users.id, userB))
        await db.$client.end()
      }
    }
  )
})

describe("stored backup verification", () => {
  const cases = [
    {
      url: "/databases/db-1/backups/b-1/verify",
      resource: { db: { id: "db-1" } },
      table: backups,
    },
    {
      url: "/apps/app-1/volumes/vol-1/backups/b-1/verify",
      resource: { id: "vol-1", app_id: "app-1" },
      table: volume_backups,
    },
  ]
  for (const { url, resource, table } of cases) {
    it(`verifies all bytes at ${url} without restoring or modifying the file`, async () => {
      runRestoreMock.mockClear()
      const dir = await mkdtemp(path.join(tmpdir(), "ploydok-verify-"))
      tempDirs.push(dir)
      const location = path.join(dir, "sample")
      const original = "test content"
      const backup = {
        id: "b-1",
        location,
        size_bytes: Buffer.byteLength(original),
        content_sha256: createHash("sha256").update(original).digest("hex"),
        status: "succeeded",
      }

      for (const content of [original, original.toUpperCase()]) {
        await writeFile(location, content)
        const { db, updates, deletes } = buildDb([[resource], [backup]])
        const res = await wrapRouter(db).fetch(req("POST", url))
        const ok = content === original
        expect(res.status).toBe(200)
        expect(await res.json()).toEqual({ ok })
        expect(updates).toEqual([
          {
            table,
            values: {
              restore_check_status: ok ? "success" : "failure",
              restore_checked_at: expect.any(Date),
            },
          },
        ])
        expect(deletes).toHaveLength(0)
        expect(await readFile(location, "utf8")).toBe(content)
      }
      expect(runRestoreMock).not.toHaveBeenCalled()
    })

    it(`leaves inaccessible and older artifacts untouched at ${url}`, async () => {
      const unavailable = buildDb([[]])
      const legacy = buildDb([[resource], [{ id: "b-1", status: "succeeded" }]])
      const missing = await wrapRouter(unavailable.db).fetch(req("POST", url))
      const noChecksum = await wrapRouter(legacy.db).fetch(req("POST", url))
      expect(missing.status).toBe(404)
      expect(noChecksum.status).toBe(409)
      expect(unavailable.updates).toHaveLength(0)
      expect(legacy.updates).toHaveLength(0)
    })
  }
})

describe("database backup routes", () => {
  it("refuses a restore backup from another database without invoking restore", async () => {
    runRestoreMock.mockClear()
    const { db, inserts, updates, deletes } = buildDb([
      [{ db: { id: "db-a", name: "primary", kind: "postgres", project_id: "project-a" } }],
      [{ id: "backup-b", database_id: "db-b" }],
    ])

    const res = await wrapRouter(db).fetch(
      req("POST", "/databases/db-a/restore", {
        backupId: "backup-b",
        ageIdentity: "AGE-PRIVATE-KEY-MUST-NOT-BE-AUDITED",
        confirm: "restore primary",
      })
    )

    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({
      error: { code: "BACKUP_NOT_FOUND", message: "Backup not found" },
    })
    expect(runRestoreMock).not.toHaveBeenCalled()
    expect(updates).toHaveLength(0)
    expect(deletes).toHaveLength(0)

    const auditRows = inserts.filter(
      (entry) => (entry as { table: unknown }).table === audit_log
    ) as Array<{ values: Record<string, unknown> }>
    expect(auditRows).toHaveLength(1)
    expect(auditRows[0]?.values).toMatchObject({
      user_id: fakeUser.id,
      action: "database.restore.rejected",
      target_type: "database",
      target_id: "db-a",
      org_id: "project-a",
    })
    const metadata = String(auditRows[0]?.values.metadata)
    expect(metadata).toContain('"backup_id":"backup-b"')
    expect(metadata).toContain('"reason":"backup_database_mismatch"')
    expect(metadata).not.toContain("AGE-PRIVATE-KEY-MUST-NOT-BE-AUDITED")
  })

  it("passes the URL database as the restore target for an owned backup", async () => {
    runRestoreMock.mockClear()
    const { db, inserts, updates, deletes } = buildDb([
      [{ db: { id: "db-a", name: "primary", kind: "postgres" } }],
      [{ id: "backup-a", database_id: "db-a" }],
    ])

    const res = await wrapRouter(db).fetch(
      req("POST", "/databases/db-a/restore", {
        backupId: "backup-a",
        ageIdentity: "AGE-PRIVATE-KEY",
        confirm: "restore primary",
      })
    )

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
    expect(runRestoreMock).toHaveBeenCalledWith(db, {
      backupId: "backup-a",
      databaseId: "db-a",
      onProgress: expect.any(Function),
      ageIdentity: "AGE-PRIVATE-KEY",
    })
    const received = mock(() => {})
    const other = mock(() => {})
    const unsubscribe = eventBus.subscribe("user:user-1", received)
    const unsubscribeOther = eventBus.subscribe("user:other", other)
    try {
      const args = runRestoreMock.mock.calls[0] as unknown as [
        Db, { onProgress: (values: Record<string, unknown>) => void },
      ]
      const counts = { phase: "transferring", bytes: 24, totalBytes: 40 }
      args[1].onProgress({ ...counts, unexpected: "private" })
      expect(received).toHaveBeenCalledWith(expect.objectContaining({
        type: "database.restore.progress",
        data: { databaseId: "db-a", backupId: "backup-a", ...counts },
      }))
      expect(other).not.toHaveBeenCalled()
      expect(eventBus.replay("user:user-1", 10)).toHaveLength(0)
    } finally {
      unsubscribe()
      unsubscribeOther()
    }
    expect(inserts).toHaveLength(0)
    expect(updates).toHaveLength(0)
    expect(deletes).toHaveLength(0)
  })

  it.each(["mysql", "mariadb"] as const)(
    "accepts backup-now and restore for a managed %s database",
    async (kind) => {
      runBackupOnceMock.mockClear()
      runRestoreMock.mockClear()

      const backupNowDb = buildDb([
        [{ db: { id: "db-sql", name: "sql", kind, project_id: "project-a" } }],
        [{ id: "cfg-sql" }],
      ])
      const backupNow = await wrapRouter(backupNowDb.db).fetch(
        req("POST", "/databases/db-sql/backup-now")
      )
      expect(backupNow.status).toBe(200)
      expect(runBackupOnceMock).toHaveBeenCalledWith(backupNowDb.db, "db-sql")

      const restoreDb = buildDb([
        [{ db: { id: "db-sql", name: "sql", kind } }],
        [{ id: "backup-sql", database_id: "db-sql" }],
      ])
      const restore = await wrapRouter(restoreDb.db).fetch(
        req("POST", "/databases/db-sql/restore", {
          backupId: "backup-sql",
          confirm: "restore sql",
        })
      )
      expect(restore.status).toBe(200)
      expect(await restore.json()).toEqual({ ok: true })
      expect(runRestoreMock).toHaveBeenCalledWith(restoreDb.db, {
        backupId: "backup-sql",
        databaseId: "db-sql",
        onProgress: expect.any(Function),
      })
    }
  )

  it("refuses backup-now and restore for an engine without dump support", async () => {
    runBackupOnceMock.mockClear()
    runRestoreMock.mockClear()
    const { db } = buildDb([
      [{ db: { id: "db-libsql", name: "lite", kind: "libsql" } }],
    ])

    const backupNow = await wrapRouter(db).fetch(
      req("POST", "/databases/db-libsql/backup-now")
    )
    expect(backupNow.status).toBe(409)
    expect(await backupNow.json()).toMatchObject({
      error: { code: "BACKUP_UNSUPPORTED" },
    })
    expect(runBackupOnceMock).not.toHaveBeenCalled()

    const restoreDb = buildDb([
      [{ db: { id: "db-libsql", name: "lite", kind: "libsql" } }],
    ])
    const restore = await wrapRouter(restoreDb.db).fetch(
      req("POST", "/databases/db-libsql/restore", {
        backupId: "backup-lite",
        confirm: "restore lite",
      })
    )
    expect(restore.status).toBe(409)
    expect(runRestoreMock).not.toHaveBeenCalled()
  })

  it("refuses database backup deletion without the database write scope", async () => {
    const { db, deletes } = buildDb([
      [
        {
          backup: {
            id: "database-backup-1",
            config_id: null,
            location: "/path/that-must-not-be-deleted.dump",
          },
          db: { id: "db-a" },
        },
      ],
    ])

    const res = await wrapRouter(db, {
      ...fakeUser,
      token_scopes: ["apps:write"],
    }).fetch(req("DELETE", "/backups/database-backup-1"))

    expect(res.status).toBe(403)
    expect((await res.json()) as { error: { code: string } }).toMatchObject({
      error: { code: "FORBIDDEN" },
    })
    expect(deletes).toHaveLength(0)
  })

  it("refuses volume backup deletion without the app write scope", async () => {
    const { db, deletes } = buildDb([
      [],
      [
        {
          backup: {
            id: "volume-backup-1",
            config_id: null,
            location: "/path/that-must-not-be-deleted.tar",
          },
          app: { id: "app-a" },
          volume: { id: "volume-a" },
        },
      ],
    ])

    const res = await wrapRouter(db, {
      ...fakeUser,
      token_scopes: ["databases:write"],
    }).fetch(req("DELETE", "/backups/volume-backup-1"))

    expect(res.status).toBe(403)
    expect((await res.json()) as { error: { code: string } }).toMatchObject({
      error: { code: "FORBIDDEN" },
    })
    expect(deletes).toHaveLength(0)
  })

  it("requires database scopes for database backup config reads", async () => {
    const { db } = buildDb([])

    const res = await wrapRouter(db, {
      ...fakeUser,
      token_scopes: ["apps:read"],
    }).fetch(req("GET", "/databases/db-1/backup-config"))

    expect(res.status).toBe(403)
    const body = (await res.json()) as { error: { code: string } }
    expect(body.error.code).toBe("FORBIDDEN")
  })

  it("allows databases:* scope for database backup config reads", async () => {
    const dbRow = { id: "db-1", name: "primary" }
    const configRow = {
      id: "cfg-1",
      database_id: "db-1",
      destination_kind: "local",
      s3_endpoint: null,
      s3_bucket: null,
      s3_prefix: null,
      s3_region: null,
      s3_credentials_secret_id: null,
      schedule_cron: "0 3 * * *",
      retention_days: 7,
      age_recipient_public_key: null,
      enabled: true,
      last_run_at: null,
      last_error: null,
      created_at: new Date("2026-04-28T10:00:00.000Z"),
    }
    const { db } = buildDb([[{ db: dbRow }], [configRow]])

    const res = await wrapRouter(db, {
      ...fakeUser,
      token_scopes: ["databases:*"],
    }).fetch(req("GET", "/databases/db-1/backup-config"))

    expect(res.status).toBe(200)
    const body = (await res.json()) as { config: { id: string } }
    expect(body.config.id).toBe("cfg-1")
  })

  test.skipIf(!testPgUrl)(
    "does not delete a volume backup whose volume belongs to another app",
    async () => {
      const db = createDb(testPgUrl!)
      const dir = await mkdtemp(path.join(tmpdir(), "ploydok-volume-delete-"))
      tempDirs.push(dir)
      const suffix = nanoid(8)
      const now = new Date()
      const userA = `volume-delete-user-a-${suffix}`
      const userB = `volume-delete-user-b-${suffix}`
      const projectA = `volume-delete-project-a-${suffix}`
      const projectB = `volume-delete-project-b-${suffix}`
      const appA = `volume-delete-app-a-${suffix}`
      const appB = `volume-delete-app-b-${suffix}`
      const volumeB = `volume-delete-volume-b-${suffix}`
      const backupId = `volume-delete-backup-${suffix}`
      const location = path.join(dir, "backup.tar")
      await writeFile(location, "must survive refused deletion")

      try {
        await db.insert(users).values([
          {
            id: userA,
            email: `${userA}@example.test`,
            display_name: "Volume delete user A",
            created_at: now,
            updated_at: now,
            recovery_token_hash: null,
            recovery_expires_at: null,
          },
          {
            id: userB,
            email: `${userB}@example.test`,
            display_name: "Volume delete user B",
            created_at: now,
            updated_at: now,
            recovery_token_hash: null,
            recovery_expires_at: null,
          },
        ])
        await db.insert(projects).values([
          {
            id: projectA,
            owner_id: userA,
            name: "Volume delete project A",
            slug: `volume-delete-a-${suffix}`,
            created_at: now,
          },
          {
            id: projectB,
            owner_id: userB,
            name: "Volume delete project B",
            slug: `volume-delete-b-${suffix}`,
            created_at: now,
          },
        ])
        await db.insert(memberships).values([
          {
            id: `volume-delete-membership-a-${suffix}`,
            org_id: projectA,
            user_id: userA,
            role: "owner",
            invited_at: now,
            accepted_at: now,
          },
          {
            id: `volume-delete-membership-b-${suffix}`,
            org_id: projectB,
            user_id: userB,
            role: "owner",
            invited_at: now,
            accepted_at: now,
          },
        ])
        await db.insert(apps).values([
          {
            id: appA,
            project_id: projectA,
            name: "Volume delete app A",
            slug: `volume-delete-app-a-${suffix}`,
            created_at: now,
            updated_at: now,
          },
          {
            id: appB,
            project_id: projectB,
            name: "Volume delete app B",
            slug: `volume-delete-app-b-${suffix}`,
            created_at: now,
            updated_at: now,
          },
        ])
        await db.insert(app_volumes).values({
          id: volumeB,
          app_id: appB,
          name: "data",
          mount_path: "/data",
          created_at: now,
        })
        // The volume backup row is intentionally inconsistent: its app_id is
        // app A, while its volume_id belongs to app B. Both foreign keys are
        // valid, but the row must not be treated as app A's backup.
        await db.insert(volume_backups).values({
          id: backupId,
          app_id: appA,
          volume_id: volumeB,
          config_id: null,
          destination_kind: "local",
          location,
          status: "succeeded",
          started_at: now,
          finished_at: now,
        })

        const res = await wrapRouter(db, { ...fakeUser, id: userA }).fetch(
          req("DELETE", `/backups/${backupId}`)
        )

        expect(res.status).toBe(404)
        expect(await res.json()).toEqual({
          error: { code: "NOT_FOUND", message: "Backup not found" },
        })
        expect(await readFile(location, "utf8")).toBe(
          "must survive refused deletion"
        )
        const remaining = await db
          .select({ id: volume_backups.id })
          .from(volume_backups)
          .where(eq(volume_backups.id, backupId))
        expect(remaining).toHaveLength(1)
      } finally {
        await db.delete(projects).where(eq(projects.id, projectA))
        await db.delete(projects).where(eq(projects.id, projectB))
        await db.delete(users).where(eq(users.id, userA))
        await db.delete(users).where(eq(users.id, userB))
        await db.$client.end()
      }
    }
  )
})

describe("backup mutation RBAC", () => {
  const dbRow = {
    db: { id: "db-a", name: "primary", kind: "postgres", project_id: "project-a" },
  }
  const volumeRow = {
    id: "vol-1",
    app_id: "app-1",
    name: "data",
    mount_path: "/data",
    size_limit_bytes: null,
    created_at: new Date("2026-04-28T09:00:00.000Z"),
  }

  it("forbids a member from changing backup config, running backup-now, restoring, or verifying", async () => {
    hasRoleMock.mockImplementation(async () => false)
    runRestoreMock.mockClear()

    const config = await wrapRouter(buildDb([[dbRow]]).db).fetch(
      req("PUT", "/databases/db-a/backup-config", { retentionDays: 14 })
    )
    const backupNow = await wrapRouter(buildDb([[dbRow]]).db).fetch(
      req("POST", "/databases/db-a/backup-now")
    )
    const restore = await wrapRouter(buildDb([[dbRow]]).db).fetch(
      req("POST", "/databases/db-a/restore", {
        backupId: "backup-a",
        confirm: "restore primary",
      })
    )
    const verify = await wrapRouter(buildDb([[dbRow]]).db).fetch(
      req("POST", "/databases/db-a/backups/b-1/verify")
    )

    for (const res of [config, backupNow, restore, verify]) {
      expect(res.status).toBe(403)
      expect(await res.json()).toEqual({
        error: {
          code: "FORBIDDEN",
          message: "Only organization owners and admins can perform this action",
        },
      })
    }
    expect(runRestoreMock).not.toHaveBeenCalled()
  })

  it("forbids a member from mutating volume backup config, backup-now, or verify", async () => {
    hasRoleMock.mockImplementation(async () => false)

    const config = await wrapRouter(
      buildDb([[volumeRow], [{ projectId: "proj-1" }]]).db
    ).fetch(
      req("PUT", "/apps/app-1/volumes/vol-1/backup-config", {
        retentionDays: 14,
      })
    )
    const backupNow = await wrapRouter(buildDb([[volumeRow]]).db).fetch(
      req("POST", "/apps/app-1/volumes/vol-1/backup-now")
    )
    const verify = await wrapRouter(buildDb([[volumeRow]]).db).fetch(
      req("POST", "/apps/app-1/volumes/vol-1/backups/b-1/verify")
    )

    for (const res of [config, backupNow, verify]) {
      expect(res.status).toBe(403)
    }
  })

  it("lets an owner update backup config and restore", async () => {
    hasRoleMock.mockImplementation(async () => true)
    runRestoreMock.mockClear()

    const created = {
      id: "cfg-1",
      database_id: "db-a",
      destination_id: null,
      destination_kind: "local",
      s3_prefix: null,
      schedule_cron: "0 3 * * *",
      retention_days: 14,
      age_recipient_public_key: null,
      enabled: true,
      last_run_at: null,
      last_error: null,
      created_at: new Date("2026-04-28T10:00:00.000Z"),
    }
    const config = await wrapRouter(
      buildDb([[dbRow], [], [created]]).db
    ).fetch(req("PUT", "/databases/db-a/backup-config", { retentionDays: 14 }))
    expect(config.status).toBe(201)

    const restore = await wrapRouter(
      buildDb([[dbRow], [{ id: "backup-a", database_id: "db-a" }]]).db
    ).fetch(
      req("POST", "/databases/db-a/restore", {
        backupId: "backup-a",
        confirm: "restore primary",
      })
    )
    expect(restore.status).toBe(200)
    expect(await restore.json()).toEqual({ ok: true })
    expect(runRestoreMock).toHaveBeenCalled()
  })
})
