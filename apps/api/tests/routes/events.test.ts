// SPDX-License-Identifier: AGPL-3.0-only
import { describe, test, expect, beforeEach, mock } from "bun:test"
import { Hono } from "hono"
import { nanoid } from "nanoid"
import { users } from "@ploydok/db"
import type { Db } from "@ploydok/db"
import { makeTestDb as makePgTestDb, TEST_PG_URL } from "../helpers/db-helpers"
import { signAccessToken, ACCESS_COOKIE } from "../../src/auth/jwt"
import { createSession } from "../../src/auth/sessions"
import { requireAuth } from "../../src/auth/middleware"
import { eventBus } from "../../src/worker/event-bus"
import { env } from "../../src/env"

// The router owns a DB connection, so configure it before importing the router.
const testEnv = { ...env, DATABASE_URL: TEST_PG_URL ?? env.DATABASE_URL }
mock.module("../../src/env", () => ({ env: testEnv }))
const { eventsRouter } = await import("../../src/routes/events")

// ---------------------------------------------------------------------------
// Test DB helper — in-memory SQLite with the users table only
// ---------------------------------------------------------------------------

const skip = !TEST_PG_URL
if (skip) console.log("[events.test] PLOYDOK_TEST_PG_URL not set — skipping")

async function makeTestDb() {
  const { db } = await makePgTestDb()
  return db
}

type TestDb = Db

async function createTestUser(db: TestDb, id = nanoid()) {
  const now = new Date()
  await db.insert(users).values({
    id,
    email: `user-${id}@test.com`,
    display_name: "Test User",
    created_at: now,
    updated_at: now,
    recovery_token_hash: null,
    recovery_expires_at: null,
  })
  return { id, email: `user-${id}@test.com` }
}

// ---------------------------------------------------------------------------
// Test app builder — mounts requireAuth + eventsRouter under /events
// ---------------------------------------------------------------------------

function buildTestApp(db: TestDb) {
  const honoApp = new Hono()
  honoApp.use("/events", requireAuth(db))
  honoApp.route("/events", eventsRouter)
  return honoApp
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function makeAuthCookie(db: TestDb, userId: string, email: string): Promise<string> {
  const { sessionId } = await createSession(db, { userId, userAgent: "test", ip: "127.0.0.1" })
  const token = await signAccessToken({ userId, email, sessionId })
  return `${ACCESS_COOKIE}=${encodeURIComponent(token)}`
}

/** Collect lines from an SSE Response until `count` data events are received or timeout. */
async function collectSseEvents(
  res: Response,
  count: number,
  timeoutMs = 2_000,
): Promise<string[]> {
  const events: string[] = []
  const reader = res.body!.getReader()
  const decoder = new TextDecoder()
  let buf = ""

  const deadline = Date.now() + timeoutMs

  while (events.length < count && Date.now() < deadline) {
    const { value, done } = await reader.read()
    if (done) break
    buf += decoder.decode(value, { stream: true })

    // Parse SSE lines: lines starting with "data:" are data events.
    const lines = buf.split("\n")
    buf = lines.pop() ?? "" // keep incomplete last line
    for (const line of lines) {
      if (line.startsWith("data:")) {
        events.push(line.slice("data:".length).trim())
      }
    }
  }

  reader.cancel()
  return events
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe.skipIf(skip)("GET /events", () => {
  let db: TestDb

  beforeEach(async () => {
    db = await makeTestDb()
  })

  // -------------------------------------------------------------------------
  // 1. No cookie → 401
  // -------------------------------------------------------------------------
  test("returns 401 without cookie", async () => {
    const app = buildTestApp(db)
    const res = await app.request("/events")
    expect(res.status).toBe(401)
    const body = (await res.json()) as { error: { code: string } }
    expect(body.error.code).toBe("UNAUTHENTICATED")
  })

  // -------------------------------------------------------------------------
  // 2. Valid cookie → 200 + text/event-stream
  // -------------------------------------------------------------------------
  test("returns 200 with text/event-stream content-type for valid cookie", async () => {
    const { id: uid, email } = await createTestUser(db)
    const cookie = await makeAuthCookie(db, uid, email)

    const app = buildTestApp(db)

    const ac = new AbortController()
    const res = await app.request("/events", {
      headers: { cookie },
      signal: ac.signal,
    })

    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toContain("text/event-stream")

    // Clean up stream
    ac.abort()
    await res.body?.cancel()
  })

  // -------------------------------------------------------------------------
  // 3. Replay: events published before connect are received at connect time
  // -------------------------------------------------------------------------
  test("replays events published before connection", async () => {
    const { id: uid, email } = await createTestUser(db)
    const channel = `user:${uid}`
    const cookie = await makeAuthCookie(db, uid, email)

    // Publish 2 events before connecting
    eventBus.publish(channel, { type: "build.started", appId: "app-1", message: "Build started" })
    eventBus.publish(channel, { type: "build.succeeded", appId: "app-1", message: "Build done" })

    const app = buildTestApp(db)
    const res = await app.request("/events", { headers: { cookie } })

    expect(res.status).toBe(200)

    const events = await collectSseEvents(res, 2)
    expect(events).toHaveLength(2)

    const first = JSON.parse(events[0]!) as {
      type: string
      message: string
      replay?: boolean
    }
    expect(first.type).toBe("build.started")
    expect(first.replay).toBe(true)
    const second = JSON.parse(events[1]!) as {
      type: string
      message: string
      replay?: boolean
    }
    expect(second.type).toBe("build.succeeded")
    expect(second.replay).toBe(true)
  })

  // -------------------------------------------------------------------------
  // 4. Live: events published after connect are received
  // -------------------------------------------------------------------------
  test("delivers live events published after connection", async () => {
    const { id: uid, email } = await createTestUser(db)
    const channel = `user:${uid}`
    const cookie = await makeAuthCookie(db, uid, email)

    const app = buildTestApp(db)
    const res = await app.request("/events", { headers: { cookie } })

    expect(res.status).toBe(200)

    // Publish after a short delay to let the subscriber register
    const publishPromise = new Promise<void>((resolve) => {
      setTimeout(() => {
        eventBus.publish(channel, { type: "deploy.status_change", appId: "app-2", message: "Deployed" })
        resolve()
      }, 50)
    })

    const [events] = await Promise.all([collectSseEvents(res, 1), publishPromise])

    expect(events).toHaveLength(1)
    const evt = JSON.parse(events[0]!) as { type: string; message: string }
    expect(evt.type).toBe("deploy.status_change")
    expect(evt.message).toBe("Deployed")
  })
})

// ---------------------------------------------------------------------------
// GET /events/history: durable notification history
// ---------------------------------------------------------------------------

describe.skipIf(skip)("GET /events/history", () => {
  let db: TestDb

  beforeEach(async () => {
    db = await makeTestDb()
  })

  function buildHistoryApp() {
    const honoApp = new Hono()
    honoApp.use("/events/*", requireAuth(db))
    honoApp.route("/events", eventsRouter)
    return honoApp
  }

  type HistoryBody = {
    items: Array<{ id: string; type: string; t: number; appId?: string }>
    nextBefore: string | null
  }

  test("stores what the bus publishes and returns only the caller's events, newest first, by page", async () => {
    const { createInAppStore } = await import("../../src/notify/in-app-store")
    const { listNotifications } = await import("@ploydok/db/queries")
    const owner = await createTestUser(db)
    const other = await createTestUser(db)
    const cookie = await makeAuthCookie(db, owner.id, owner.email)

    eventBus.setSink(createInAppStore(db))
    try {
      const base = Date.now() - 10_000
      for (let i = 0; i < 3; i++) {
        eventBus.publish(`user:${owner.id}`, {
          type: "backup.failed",
          appId: "app1",
          message: `m${i}`,
          t: base + i * 1000,
        })
      }
      const duplicateId = nanoid()
      for (let i = 0; i < 2; i++) {
        eventBus.publish(`user:${other.id}`, {
          id: duplicateId,
          type: "build.failed",
          message: "theirs",
        })
      }
      // Telemetry travels on the bus but is not a notification.
      eventBus.publish(`user:${owner.id}`, {
        type: "provider.sync.progress",
        message: "page 2",
      })
    } finally {
      eventBus.setSink(null)
    }

    // The store writes without blocking the publisher.
    const deadline = Date.now() + 2_000
    while (Date.now() < deadline) {
      const stored = await listNotifications(db, owner.id, { limit: 10 })
      const theirs = await listNotifications(db, other.id, { limit: 10 })
      if (stored.length === 3 && theirs.length === 1) break
      await new Promise((r) => setTimeout(r, 20))
    }
    expect(await listNotifications(db, other.id, { limit: 10 })).toHaveLength(1)

    const app = buildHistoryApp()
    const first = await app.request("/events/history?limit=2", {
      headers: { cookie },
    })
    expect(first.status).toBe(200)
    const page1 = (await first.json()) as HistoryBody
    expect(page1.items.map((it) => it.type)).toEqual([
      "backup.failed",
      "backup.failed",
    ])
    expect(page1.items[0]!.t).toBeGreaterThan(page1.items[1]!.t)
    expect(page1.items[0]!.appId).toBe("app1")
    expect(page1.nextBefore).not.toBeNull()

    const second = await app.request(
      `/events/history?limit=2&before=${encodeURIComponent(page1.nextBefore!)}`,
      { headers: { cookie } },
    )
    const page2 = (await second.json()) as HistoryBody
    expect(page2.items).toHaveLength(1)
    expect(page2.nextBefore).toBeNull()
  })

  test("inbox scope finds outcomes behind the containers a restart replaced", async () => {
    const { insertNotification } = await import("@ploydok/db/queries")
    const { id, email } = await createTestUser(db)
    const cookie = await makeAuthCookie(db, id, email)
    const base = Date.now() - 100_000
    const container = (kind: string, status: string) => ({ container: { kind, status } })
    const events = [
      { type: "system.cleanup.completed" },
      { type: "container.health", data: container("database", "exited") },
      { type: "build.started" },
      ...Array.from({ length: 30 }, () => ({
        type: "container.health",
        data: container("app", "running"),
      })),
      { type: "container.health", data: container("database", "running") },
    ]
    for (const [index, event] of events.entries())
      await insertNotification(db, {
        id: nanoid(), user_id: id, message: "m", created_at: new Date(base + index * 1000), ...event,
      })

    const res = await buildHistoryApp().request("/events/history?limit=20&scope=inbox", {
      headers: { cookie },
    })
    const body = (await res.json()) as HistoryBody
    expect(body.items.map((item) => item.type)).toEqual([
      "container.health",
      "system.cleanup.completed",
    ])
    expect(body.nextBefore).toBeNull()
  })

  test("inbox scope pages through outcomes, even past a full window of noise", async () => {
    const { insertNotification } = await import("@ploydok/db/queries")
    const { id, email } = await createTestUser(db)
    const cookie = await makeAuthCookie(db, id, email)
    const base = Date.now() - 1_000_000
    const types = [
      "backup.failed",
      ...Array.from({ length: 300 }, () => "build.started"),
      "build.failed",
      "build.succeeded",
    ]
    for (const [index, type] of types.entries())
      await insertNotification(db, {
        id: nanoid(), user_id: id, message: "m", type, created_at: new Date(base + index * 1000),
      })

    const app = buildHistoryApp()
    const seen: Array<string> = []
    let before: string | null = null
    let pages = 0
    do {
      const query = new URLSearchParams({ limit: "1", scope: "inbox", ...(before ? { before } : {}) })
      const res = await app.request(`/events/history?${query}`, { headers: { cookie } })
      const body = (await res.json()) as HistoryBody
      seen.push(...body.items.map((item) => item.type))
      before = body.nextBefore
      pages += 1
    } while (before && pages < 10)
    expect(seen).toEqual(["build.succeeded", "build.failed", "backup.failed"])
    expect(before).toBeNull()
  })

  test("rejects a malformed query with 400 and an anonymous caller with 401", async () => {
    const { id, email } = await createTestUser(db)
    const cookie = await makeAuthCookie(db, id, email)
    const app = buildHistoryApp()

    const bad = await app.request("/events/history?limit=0", {
      headers: { cookie },
    })
    expect(bad.status).toBe(400)
    const badCursor = await app.request("/events/history?before=yesterday", {
      headers: { cookie },
    })
    expect(badCursor.status).toBe(400)
    expect((await app.request("/events/history")).status).toBe(401)
  })
})
