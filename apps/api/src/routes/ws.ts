// SPDX-License-Identifier: AGPL-3.0-only
//
// WebSocket log streaming — M3.2
//
// Endpoints:
//   GET /ws/apps/:id/build/:buildId  — stream build logs (channel: build:{buildId})
//   GET /ws/apps/:id/logs            — stream runtime logs
//   GET /ws/databases/:id/logs       — stream database container logs
//   GET /ws/services/:id/logs        — stream service container logs
//
// Auth: cookie ploydok_access verified before upgrade.
// Apps: user must own the project that contains the app.
// Databases/services: any accepted member of the parent project.
//
// Message format (server → client): { t: number, line: string }
// Heartbeat: server pings every 30 s; client must respond with pong or
//            the server closes the connection after 2 missed heartbeats.
//
// Implementation note:
//   Hono does not expose a built-in WebSocket adapter for Bun by default.
//   We use `createBunWebSocket` from `hono/bun` which injects a `upgradeWebSocket`
//   middleware that calls `server.upgrade()` under the hood.
//   The caller (index.ts) must pass the `websocket` handler from this module
//   to `Bun.serve({ ..., websocket })`.

import { Hono } from "hono"
import type { Context, Next } from "hono"
import { createBunWebSocket } from "hono/bun"
import { eq, and, inArray, isNotNull } from "drizzle-orm"
import { createDb, apps, projects, memberships, databases } from "@ploydok/db"
import { getBuildForApp, getServiceForUser } from "@ploydok/db/queries"
import { verifyAccessToken, ACCESS_COOKIE } from "../auth/jwt"
import { isActiveSession } from "../auth/session-guard"
import { logBus } from "../worker/log-bus"
import { getRequestLogs, runtimeLogSource } from "../services/request-logs"
import { env } from "../env"
import type { LogEntry } from "../worker/log-bus"
import { getSharedAgent } from "../debug/singletons"
import { appLogSource, logContainers, serviceLogSource } from "../services/log-provenance"
import type { LogContainer } from "../services/log-provenance"

// ---------------------------------------------------------------------------
// BunWebSocket adapter — the `websocket` object must be forwarded to Bun.serve.
// ---------------------------------------------------------------------------

export const { upgradeWebSocket, websocket: wsHandler } = createBunWebSocket()

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const HEARTBEAT_INTERVAL_MS = 30_000
const MAX_MISSED_PINGS = 2
const REPLAY_LIMIT = 1_000

// ---------------------------------------------------------------------------
// Auth helper — extracted from request context before upgrade.
// ---------------------------------------------------------------------------

function parseCookies(header: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const part of header.split(";")) {
    const idx = part.indexOf("=")
    if (idx === -1) continue
    const k = part.slice(0, idx).trim()
    const v = part.slice(idx + 1).trim()
    out[k] = decodeURIComponent(v)
  }
  return out
}

/**
 * Verifies the access cookie, then rejects revoked or expired sessions.
 * Returns null if the token is missing, invalid, or the session is inactive.
 */
export async function getUserIdFromRequest(
  req: Request
): Promise<string | null> {
  const cookieHeader = req.headers.get("cookie") ?? ""
  const cookies = parseCookies(cookieHeader)
  const token = cookies[ACCESS_COOKIE]
  if (!token) return null
  try {
    const payload = await verifyAccessToken(token)
    const userId = payload.sub
    const sessionId = payload.session_id
    if (!userId || !sessionId) return null
    if (!(await isActiveSession(db, userId, sessionId))) return null
    return userId
  } catch {
    return null
  }
}

const db = createDb(env.DATABASE_URL)

async function rejectInactiveWsSession(c: Context, next: Next) {
  const userId = await getUserIdFromRequest(c.req.raw)
  if (!userId) {
    return c.json(
      {
        error: {
          code: "UNAUTHENTICATED",
          message: "Authentication required",
        },
      },
      401
    )
  }
  await next()
}

// ---------------------------------------------------------------------------
// Ownership check
// ---------------------------------------------------------------------------

/**
 * Returns true if `userId` can manage runtime (owner or admin) of the project that contains `appId`.
 */
async function userOwnsApp(appId: string, userId: string): Promise<boolean> {
  const rows = await db
    .select({ id: projects.id })
    .from(projects)
    .innerJoin(apps, eq(apps.project_id, projects.id))
    .innerJoin(
      memberships,
      and(
        eq(memberships.org_id, projects.id),
        eq(memberships.user_id, userId),
        inArray(memberships.role, ["owner", "admin"]),
        isNotNull(memberships.accepted_at)
      )
    )
    .where(eq(apps.id, appId))
    .limit(1)

  return rows.length > 0
}

// ---------------------------------------------------------------------------
// Generic log stream handler factory
// ---------------------------------------------------------------------------

function createLogStreamHandler(
  getChannelAndAuth: (
    c: Parameters<typeof upgradeWebSocket>[0]
  ) => Promise<{ channel: string; userId: string } | null>
) {
  return upgradeWebSocket((c) => {
    // Per-connection mutable state.
    let unsubscribe: (() => void) | null = null
    let pingTimer: ReturnType<typeof setInterval> | null = null
    let missedPings = 0
    let channel = ""

    return {
      async onOpen(_evt, ws) {
        // 1. Authenticate + authorize.
        const result = await getChannelAndAuth(c)
        if (!result) {
          ws.close(4001, "unauthorized")
          return
        }
        channel = result.channel

        // 2. Replay buffered history.
        const history = logBus.replay(channel, REPLAY_LIMIT)
        for (const entry of history) {
          ws.send(JSON.stringify(entry))
        }

        // 3. Subscribe to live entries.
        unsubscribe = logBus.subscribe(channel, (entry: LogEntry) => {
          ws.send(JSON.stringify(entry))
        })

        // 4. Start heartbeat — sends a ping JSON message every 30 s.
        //    Bun's WS API exposes ws.send for data; actual ping frames are
        //    handled at transport level.  We track pong responses via onMessage.
        pingTimer = setInterval(() => {
          missedPings++
          if (missedPings > MAX_MISSED_PINGS) {
            ws.close(1001, "heartbeat timeout")
            return
          }
          ws.send(JSON.stringify({ type: "ping", t: Date.now() }))
        }, HEARTBEAT_INTERVAL_MS)
      },

      onMessage(msg, _ws) {
        // Client responded to a ping — reset missed counter.
        try {
          const data = JSON.parse(
            typeof msg.data === "string" ? msg.data : String(msg.data)
          ) as unknown
          if (
            typeof data === "object" &&
            data !== null &&
            (data as { type?: unknown }).type === "pong"
          ) {
            missedPings = 0
          }
        } catch {
          // Non-JSON messages are silently ignored.
        }
      },

      onClose() {
        if (pingTimer) {
          clearInterval(pingTimer)
          pingTimer = null
        }
        if (unsubscribe) {
          unsubscribe()
          unsubscribe = null
        }
      },
    }
  })
}

type ContainerLogResolve =
  | { status: "unauthorized" }
  | { status: "missing" }
  | {
      status: "ok"
      containerId: string
      containers: Array<LogContainer>
      index: number
    }

type WsContext = Parameters<typeof upgradeWebSocket>[0]

function createContainerLogStreamHandler(
  resolve: (c: WsContext, userId: string) => Promise<ContainerLogResolve>,
  appRuntime = false
) {
  return upgradeWebSocket((c) => {
    let pingTimer: ReturnType<typeof setInterval> | null = null
    let missedPings = 0
    let closed = false
    let stopStreaming: (() => void) | null = null
    let stopRequests: (() => void) | null = null

    return {
      async onOpen(_evt, ws) {
        const userId = await getUserIdFromRequest(c.req.raw)
        if (!userId) {
          ws.close(4001, "unauthorized")
          return
        }

        const source = appRuntime
          ? runtimeLogSource(c.req.query("source"))
          : "app"
        if (!source) {
          ws.close(1008, "invalid source")
          return
        }
        if (appRuntime && source !== "app") {
          if (!(await userOwnsApp(c.req.param("id") ?? "", userId))) {
            ws.close(4001, "unauthorized")
            return
          }
          if (closed) return
          const requests = getRequestLogs(db)
          const appId = c.req.param("id")!
          const history = await requests.replay(appId)
          if (closed) return
          for (const entry of history) ws.send(JSON.stringify(entry))
          stopRequests = requests.subscribe(appId, (entry) => {
            if (!closed) ws.send(JSON.stringify(entry))
          })
        }
        const resolved =
          source === "requests"
            ? { status: "missing" as const }
            : await resolve(c, userId).catch(() => null)
        if (closed) return
        if (!resolved) {
          ws.close(1011, "container inventory unavailable")
          return
        }
        if (resolved.status === "unauthorized") {
          ws.close(4001, "unauthorized")
          return
        }

        if (resolved.status === "missing" && source === "app") {
          ws.send(JSON.stringify({ type: "runtime.missing", t: Date.now() }))
          ws.close(1000, "no runtime container")
          return
        }

        if (resolved.status === "ok")
          ws.send(
            JSON.stringify({
              type: "runtime.source",
              containers: resolved.containers,
              index: resolved.index,
            })
          )

        pingTimer = setInterval(() => {
          missedPings++
          if (missedPings > MAX_MISSED_PINGS) {
            ws.close(1001, "heartbeat timeout")
            return
          }
          ws.send(JSON.stringify({ type: "ping", t: Date.now() }))
        }, HEARTBEAT_INTERVAL_MS)

        if (resolved.status !== "ok") return
        const iterator = getSharedAgent()
          .containerLogs({
            containerId: resolved.containerId,
            follow: true,
            sinceUnix: 0,
            tail: REPLAY_LIMIT,
          })
          [Symbol.asyncIterator]()

        stopStreaming = () => {
          void iterator.return?.()
        }

        void (async () => {
          try {
            for (;;) {
              const next = await iterator.next()
              if (closed) break
              if (next.done) {
                // A stopped task cannot send more logs. Hand off to the
                // snapshot and reconnect path instead of pinging forever.
                if (!appRuntime) ws.close(1000, "container log stream ended")
                break
              }
              const line = next.value
              ws.send(
                JSON.stringify({
                  t: Date.parse(line.timestamp) || Date.now(),
                  line: line.line,
                  stream:
                    line.stream === "stdout" || line.stream === "stderr"
                      ? line.stream
                      : undefined,
                })
              )
            }
          } catch {
            if (!closed) {
              ws.close(1011, "runtime log stream failed")
            }
          }
        })()
      },

      onMessage(msg, _ws) {
        try {
          const data = JSON.parse(
            typeof msg.data === "string" ? msg.data : String(msg.data)
          ) as unknown
          if (
            typeof data === "object" &&
            data !== null &&
            (data as { type?: unknown }).type === "pong"
          ) {
            missedPings = 0
          }
        } catch {
          // Non-JSON messages are silently ignored.
        }
      },

      onClose() {
        closed = true
        stopStreaming?.()
        stopRequests?.()
        if (pingTimer) {
          clearInterval(pingTimer)
          pingTimer = null
        }
      },
    }
  })
}

async function resolveAppRuntimeContainer(
  c: WsContext,
  userId: string
): Promise<ContainerLogResolve> {
  const appId = c.req.param("id") ?? ""
  if (!appId) return { status: "unauthorized" }

  const ownedRows = await db
    .select({
      id: apps.id,
      container_id: apps.container_id,
      runtime_mode: apps.runtime_mode,
    })
    .from(apps)
    .innerJoin(projects, eq(apps.project_id, projects.id))
    .where(eq(apps.id, appId))
    .limit(1)

  const app = ownedRows[0]
  const ownsApp = await userOwnsApp(appId, userId)
  if (!app || !ownsApp) return { status: "unauthorized" }

  const provenance = await appLogSource(
    getSharedAgent(),
    app,
    c.req.query("container")
  )
  const container = provenance?.containers[provenance.index]
  if (!container || !provenance) return { status: "missing" }
  return { status: "ok", containerId: container.id, ...provenance }
}

async function resolveDatabaseContainer(
  c: WsContext,
  userId: string
): Promise<ContainerLogResolve> {
  const databaseId = c.req.param("id") ?? ""
  if (!databaseId) return { status: "unauthorized" }

  const rows = await db
    .select({
      id: databases.id,
      container_id: databases.container_id,
    })
    .from(databases)
    .innerJoin(projects, eq(databases.project_id, projects.id))
    .innerJoin(
      memberships,
      and(
        eq(memberships.org_id, projects.id),
        eq(memberships.user_id, userId),
        isNotNull(memberships.accepted_at)
      )
    )
    .where(eq(databases.id, databaseId))
    .limit(1)

  const row = rows[0]
  if (!row) return { status: "unauthorized" }
  if (!row.container_id) return { status: "missing" }
  return {
    status: "ok",
    containerId: row.container_id,
    containers: await logContainers(getSharedAgent(), [row.container_id]),
    index: 0,
  }
}

async function resolveServiceContainer(
  c: WsContext,
  userId: string
): Promise<ContainerLogResolve> {
  const serviceId = c.req.param("id") ?? ""
  if (!serviceId) return { status: "unauthorized" }

  const svc = await getServiceForUser(db, serviceId, userId)
  if (!svc) return { status: "unauthorized" }

  const idxRaw = Number(c.req.query("container") ?? 0)
  const idx = Number.isFinite(idxRaw) ? Math.max(0, Math.floor(idxRaw)) : 0
  const source = await serviceLogSource(getSharedAgent(), svc, idx)
  return source ? { status: "ok", ...source } : { status: "missing" }
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

export const wsRouter = new Hono()

// GET /ws/apps/:id/build/:buildId — build log stream
wsRouter.get(
  "/apps/:id/build/:buildId",
  rejectInactiveWsSession,
  createLogStreamHandler(async (c) => {
    const appId = c.req.param("id") ?? ""
    const buildId = c.req.param("buildId") ?? ""

    if (!appId || !buildId) return null

    const userId = await getUserIdFromRequest(c.req.raw)
    if (!userId) return null

    const owned = await userOwnsApp(appId, userId)
    if (!owned) return null

    const build = await getBuildForApp(db, buildId, appId)
    if (!build) return null

    return { channel: `build:${buildId}`, userId }
  })
)

// GET /ws/apps/:id/logs — runtime log stream
wsRouter.get(
  "/apps/:id/logs",
  rejectInactiveWsSession,
  createContainerLogStreamHandler(resolveAppRuntimeContainer, true)
)

// GET /ws/databases/:id/logs — database container log stream
wsRouter.get(
  "/databases/:id/logs",
  rejectInactiveWsSession,
  createContainerLogStreamHandler(resolveDatabaseContainer)
)

// GET /ws/services/:id/logs — service container log stream
wsRouter.get(
  "/services/:id/logs",
  rejectInactiveWsSession,
  createContainerLogStreamHandler(resolveServiceContainer)
)
