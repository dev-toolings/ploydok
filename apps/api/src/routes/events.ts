// SPDX-License-Identifier: AGPL-3.0-only
//
// SSE notification stream for GET /events
//
// Auth: requireAuth(db) is mounted in app.ts before this router.
// The user is available via c.get("user").

import { Hono } from "hono"
import { streamSSE } from "hono/streaming"
import { z } from "zod"
import { createDb } from "@ploydok/db"
import { isInboxEvent } from "@ploydok/shared"
import {
  getReadState,
  listNotifications,
  markNotificationsRead,
} from "@ploydok/db/queries"
import { streamEvents } from "../event-stream"
import { readSyncStatus } from "../worker/provider-sync-status"
import { env } from "../env"
import type { AuthUser } from "../auth/middleware"

const db = createDb(env.DATABASE_URL)

export const eventsRouter = new Hono<{ Variables: { user?: AuthUser } }>()

// Exact sync receipts are not subject to notification cursors or ring eviction.
eventsRouter.get("/provider-sync/:syncId", async (c) => {
  const user = c.get("user")
  if (!user) return c.json({ error: "unauthenticated" }, 401)
  const result = await readSyncStatus(user.id, c.req.param("syncId"))
  if (!result) return c.json({ error: "sync_not_found" }, 404)
  return c.json(result)
})

// GET / — SSE stream for the authenticated user
eventsRouter.get("/", async (c) => {
  const user = c.get("user") as AuthUser | undefined

  if (!user) {
    return c.json(
      { error: { code: "UNAUTHENTICATED", message: "Authentication required" } },
      401,
    )
  }

  const channel = `user:${user.id}`
  const lastReadAt = await getReadState(db, user.id)
  const cursorMs = lastReadAt?.getTime() ?? 0

  return streamSSE(c, (stream) => streamEvents(stream, channel, cursorMs))
})

// ---------------------------------------------------------------------------
// GET /events/history: stored notifications of the caller, newest first.
// `before` is the `nextBefore` of the previous page.
// ---------------------------------------------------------------------------

const HistoryQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  before: z.string().datetime().optional(),
  // Outcomes only: what the bell, the dashboard and the page show by default.
  scope: z.enum(["all", "inbox"]).default("all"),
})

/** Rows read per inbox page, past the noise of a restart. */
const INBOX_WINDOW = 300

eventsRouter.get("/history", async (c) => {
  const user = c.get("user") as AuthUser | undefined
  if (!user) {
    return c.json(
      { error: { code: "UNAUTHENTICATED", message: "Authentication required" } },
      401,
    )
  }
  const parsed = HistoryQuery.safeParse(c.req.query())
  if (!parsed.success) {
    return c.json(
      { error: { code: "BAD_REQUEST", message: "invalid 'limit', 'before' or 'scope'" } },
      400,
    )
  }
  const { limit, before, scope } = parsed.data
  const inbox = scope === "inbox"
  // One extra row tells whether another page exists.
  const found = await listNotifications(db, user.id, {
    limit: inbox ? INBOX_WINDOW : limit + 1,
    ...(before ? { before: new Date(before) } : {}),
  })
  const rows = inbox ? found.filter(isInboxEvent) : found
  const page = rows.slice(0, limit)
  // A full window of noise may hide older outcomes: the next page starts there.
  const last =
    rows.length > limit
      ? page.at(-1)
      : inbox && found.length === INBOX_WINDOW
        ? found.at(-1)
        : undefined
  return c.json({
    items: page.map((row) => ({
      id: row.id,
      type: row.type,
      message: row.message,
      t: row.created_at.getTime(),
      ...(row.app_id ? { appId: row.app_id } : {}),
      ...(row.build_id ? { buildId: row.build_id } : {}),
      ...(row.data ? { data: row.data } : {}),
    })),
    nextBefore: last?.created_at.toISOString() ?? null,
  })
})

// ---------------------------------------------------------------------------
// GET /events/read-state — last_read_at cursor for the notification bell.
// ---------------------------------------------------------------------------

eventsRouter.get("/read-state", async (c) => {
  const user = c.get("user") as AuthUser | undefined
  if (!user) {
    return c.json(
      { error: { code: "UNAUTHENTICATED", message: "Authentication required" } },
      401,
    )
  }
  const lastReadAt = await getReadState(db, user.id)
  return c.json({
    lastReadAt: lastReadAt?.toISOString() ?? null,
  })
})

// ---------------------------------------------------------------------------
// POST /events/mark-read — bumps last_read_at to the supplied timestamp
// (defaults to "now"). The bell calls this whenever its dropdown closes.
// ---------------------------------------------------------------------------

const MarkReadBody = z.object({
  at: z.string().datetime().optional(),
})

eventsRouter.post("/mark-read", async (c) => {
  const user = c.get("user") as AuthUser | undefined
  if (!user) {
    return c.json(
      { error: { code: "UNAUTHENTICATED", message: "Authentication required" } },
      401,
    )
  }
  const raw = await c.req.json().catch(() => ({}))
  const parsed = MarkReadBody.safeParse(raw)
  if (!parsed.success) {
    return c.json(
      { error: { code: "BAD_REQUEST", message: "invalid 'at' timestamp" } },
      400,
    )
  }
  const at = parsed.data.at ? new Date(parsed.data.at) : new Date()
  await markNotificationsRead(db, user.id, at)
  return c.json({ lastReadAt: at.toISOString() })
})
