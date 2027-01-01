// SPDX-License-Identifier: AGPL-3.0-only
//
// WebSocket shell exec — proxy WS ↔ gRPC bidi ContainerExec
//
// Endpoint:
//   GET /ws/apps/:id/exec?cols=80&rows=24
//
// Auth   : cookie ploydok_access vérifié AVANT upgrade (close 4001 sinon).
// Ownership : userOwnsApp() vérifié AVANT upgrade (close 4001 sinon).
// container_id : lu depuis DB (jamais depuis la query string).
// Shell  : bash si l'image le contient, sinon /bin/sh (le param `shell` est ignoré).
//
// Frames client → server :
//   Binary                         = stdin brut
//   JSON  { type:"resize", cols, rows }
//
// Frames server → client :
//   Binary                         = stdout (tty mode — inclut stderr)
//   JSON  { type:"ready" }
//   JSON  { type:"exit",  code:N }
//   JSON  { type:"error", message:"..." }
//
// Close codes :
//   4001  unauthorized
//   4003  write proof required
//   4004  app not found / no container_id
//   1000  exit normal
//   1001  idle timeout / absolute timeout
//   1011  erreur interne

import { Hono } from "hono"
import type { Context, Next } from "hono"
import { createBunWebSocket } from "hono/bun"
import { createHmac, timingSafeEqual } from "node:crypto"
import { eq, and, inArray, isNotNull } from "drizzle-orm"
import { createDb, apps, projects, memberships } from "@ploydok/db"
import { insertAuditEntry } from "@ploydok/db/queries"
import { verifyAccessToken, ACCESS_COOKIE } from "../auth/jwt"
import { isActiveSession } from "../auth/session-guard"
import { SECOND_FACTOR_COOKIE } from "../auth/second-factor"
import { ExecCommandAuditor } from "../auth/exec-audit"
import { env } from "../env"
import { getSharedAgent } from "../debug/singletons"
import { childLogger } from "../logger"
import { resolveAppRuntimeContainerId } from "../services/runtime-target"
import type { ExecFrame } from "@ploydok/agent-proto"

// ---------------------------------------------------------------------------
// Logger
// ---------------------------------------------------------------------------

const log = childLogger("exec")

// ---------------------------------------------------------------------------
// BunWebSocket adapter
// ---------------------------------------------------------------------------

export const { upgradeWebSocket, websocket: wsExecHandler } =
  createBunWebSocket()

export type ExecMode = "ro" | "rw"

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const IDLE_TIMEOUT_MS = 900_000 // 15 min
const ABSOLUTE_TIMEOUT_MS = 3_600_000 // 1 h
// Tab completion and history need bash: Debian's /bin/sh is dash, which has
// neither. Alpine has no bash, but its BusyBox sh supports both.
// PROMPT_COMMAND runs once, after the image's own bashrc, to add the aliases.
const SHELL_SCRIPT = `if command -v bash >/dev/null 2>&1; then
  export PROMPT_COMMAND='unset PROMPT_COMMAND; alias ls="ls --color=auto" ll="ls -alF"'
  exec bash
fi
exec /bin/sh`
export const SHELL_COMMAND = ["/bin/sh", "-c", SHELL_SCRIPT]
const WRITE_PROOF_TTL_MS = 15 * 60 * 1000
const CLOSE_CODE_FORBIDDEN = 4003

// ---------------------------------------------------------------------------
// DB singleton
// ---------------------------------------------------------------------------

const db = createDb(env.DATABASE_URL)

// ---------------------------------------------------------------------------
// Auth helpers (extracted from ws.ts — duplicated per scope ownership rule)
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

function b64urlDecode(s: string): string {
  return Buffer.from(s, "base64url").toString("utf8")
}

function signSecondFactorPayload(payload: string): string {
  const hmac = createHmac("sha256", env.SESSION_SECRET)
  hmac.update(payload)
  return hmac.digest("hex")
}

interface SecondFactorCookiePayload {
  user_id: string
  verified_at: number
}

function parseSecondFactorCookie(
  raw: string
): SecondFactorCookiePayload | null {
  const decoded = decodeURIComponent(raw)
  const dotIdx = decoded.lastIndexOf(".")
  if (dotIdx === -1) return null

  const payload = decoded.slice(0, dotIdx)
  const hmac = decoded.slice(dotIdx + 1)
  const expectedHmac = signSecondFactorPayload(payload)

  try {
    const a = Buffer.from(hmac, "hex")
    const b = Buffer.from(expectedHmac, "hex")
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null
  } catch {
    return null
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(b64urlDecode(payload))
  } catch {
    return null
  }

  if (
    typeof parsed !== "object" ||
    parsed === null ||
    typeof (parsed as Record<string, unknown>)["user_id"] !== "string" ||
    typeof (parsed as Record<string, unknown>)["verified_at"] !== "number"
  ) {
    return null
  }

  return parsed as SecondFactorCookiePayload
}

export function getRequestedExecMode(req: Request): ExecMode {
  const raw = new URL(req.url).searchParams.get("mode")
  return raw === "rw" ? "rw" : "ro"
}

export function hasFreshSecondFactorCookie(
  req: Request,
  userId: string,
  now = Date.now()
): boolean {
  const cookieHeader = req.headers.get("cookie") ?? ""
  const cookies = parseCookies(cookieHeader)
  const rawCookie = cookies[SECOND_FACTOR_COOKIE]
  if (!rawCookie) return false

  const payload = parseSecondFactorCookie(rawCookie)
  if (!payload) return false

  return (
    payload.user_id === userId &&
    now - payload.verified_at <= WRITE_PROOF_TTL_MS
  )
}

/**
 * What allows a write session, or null when it must be refused. Local
 * development skips the second factor; production always sets NODE_ENV=prod.
 */
export function getExecWriteProof(
  req: Request,
  userId: string,
  nodeEnv = env.NODE_ENV
): "dev_mode" | "fresh_second_factor_cookie" | null {
  if (nodeEnv === "dev") return "dev_mode"
  return hasFreshSecondFactorCookie(req, userId)
    ? "fresh_second_factor_cookie"
    : null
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
 * Shell access is limited to runtime managers.
 */
export async function userOwnsApp(
  appId: string,
  userId: string
): Promise<boolean> {
  const projectRows = await db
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

  return projectRows.length > 0
}

// ---------------------------------------------------------------------------
// Build the initial ExecStart frame
// ---------------------------------------------------------------------------

/**
 * Constructs the ExecStart frame to send as the first gRPC message.
 * Exported for unit testing.
 */
export function buildStartFrame(
  containerId: string,
  cols: number,
  rows: number
): ExecFrame {
  return {
    start: {
      containerId,
      cmd: SHELL_COMMAND,
      tty: true,
      cols,
      rows,
      user: "",
    },
  }
}

export function closeShellSession(
  session: { send(frame: ExecFrame): void; close(): void },
  writeEnabled: boolean
) {
  try {
    // Ending gRPC alone leaves Docker's PTY open. Only a read-only shell
    // has no pending user input that Ctrl+D could submit.
    if (!writeEnabled) session.send({ stdin: Uint8Array.of(0x04) })
  } finally {
    session.close()
  }
}

// ---------------------------------------------------------------------------
// Exec WS handler
// ---------------------------------------------------------------------------

export const wsExecRouter = new Hono()

wsExecRouter.get(
  "/apps/:id/exec",
  rejectInactiveWsSession,
  upgradeWebSocket((c) => {
    const appId = c.req.param("id") ?? ""
    const cols = Math.max(1, parseInt(c.req.query("cols") ?? "80", 10) || 80)
    const rows = Math.max(1, parseInt(c.req.query("rows") ?? "24", 10) || 24)
    const requestedMode = getRequestedExecMode(c.req.raw)

    // Per-connection state
    let closed = false
    let execSession: ReturnType<
      ReturnType<typeof getSharedAgent>["containerExec"]
    > | null = null
    let idleTimer: ReturnType<typeof setTimeout> | null = null
    let absoluteTimer: ReturnType<typeof setTimeout> | null = null
    let startMs = 0
    let sessionUserId = ""
    let sessionContainerId = ""
    let sessionExecId = ""
    let writeEnabled = false
    let commandAuditor: ExecCommandAuditor | null = null
    let stdoutAuditor: ExecCommandAuditor | null = null
    let stderrAuditor: ExecCommandAuditor | null = null

    function flushAuditBuffers() {
      const pending: Array<Promise<void>> = []
      if (commandAuditor) pending.push(commandAuditor.flushFinal())
      if (stdoutAuditor) pending.push(stdoutAuditor.flushFinal())
      if (stderrAuditor) pending.push(stderrAuditor.flushFinal())
      if (pending.length === 0) return
      void Promise.allSettled(pending)
    }

    function resetIdle() {
      if (idleTimer) clearTimeout(idleTimer)
      idleTimer = setTimeout(() => {
        log.info(
          { userId: sessionUserId, appId, containerId: sessionContainerId },
          "exec.idle_timeout"
        )
        closeSession(null, 1001, "idle timeout")
      }, IDLE_TIMEOUT_MS)
    }

    function closeSession(
      ws: { close(code: number, reason?: string): void } | null,
      code: number,
      reason: string,
      exitCode?: number
    ) {
      if (closed) return
      closed = true

      if (idleTimer) {
        clearTimeout(idleTimer)
        idleTimer = null
      }
      if (absoluteTimer) {
        clearTimeout(absoluteTimer)
        absoluteTimer = null
      }

      if (execSession) {
        try {
          if (exitCode === undefined)
            closeShellSession(execSession, writeEnabled)
          else execSession.close()
        } catch {
          /* ignore */
        }
        execSession = null
      }

      if (startMs > 0) {
        log.info(
          {
            userId: sessionUserId,
            appId,
            containerId: sessionContainerId,
            sessionId: sessionExecId,
            mode: requestedMode,
            writeEnabled,
            durationMs: Date.now() - startMs,
            exitCode: exitCode ?? null,
          },
          "exec.end"
        )
      }

      flushAuditBuffers()

      if (ws) {
        ws.close(code, reason)
      }
    }

    return {
      async onOpen(_evt, ws) {
        if (!appId) {
          ws.close(4004, "missing app id")
          return
        }

        // 1. Authenticate
        const userId = await getUserIdFromRequest(c.req.raw)
        if (!userId) {
          ws.close(4001, "unauthorized")
          return
        }
        sessionUserId = userId

        // 2. Ownership check
        const owned = await userOwnsApp(appId, userId)
        if (!owned) {
          ws.close(4001, "unauthorized")
          return
        }

        // Browser WebSockets cannot initiate a dedicated WebAuthn/TOTP prompt
        // today. We therefore keep the authenticated session as the open gate
        // and require a separate fresh second-factor cookie only for rw mode.
        const writeProof =
          requestedMode === "rw" ? getExecWriteProof(c.req.raw, userId) : null
        if (requestedMode === "rw") {
          if (!writeProof) {
            ws.close(CLOSE_CODE_FORBIDDEN, "write proof required")
            return
          }
          writeEnabled = true
        }

        // 3. Resolve runtime container from DB/service state — never from
        // query string. Swarm apps select a healthy task container.
        const containerId = await resolveAppRuntimeContainerId(db, appId)
        if (!containerId) {
          ws.close(4004, "no container_id for app")
          return
        }
        sessionContainerId = containerId
        sessionExecId = crypto.randomUUID()
        commandAuditor = writeEnabled
          ? new ExecCommandAuditor(db, {
              userId,
              appId,
              containerId,
              sessionId: sessionExecId,
            })
          : null
        stdoutAuditor = new ExecCommandAuditor(
          db,
          {
            userId,
            appId,
            containerId,
            sessionId: sessionExecId,
          },
          {
            action: "app.exec.output",
            stream: "stdout",
          }
        )
        stderrAuditor = new ExecCommandAuditor(
          db,
          {
            userId,
            appId,
            containerId,
            sessionId: sessionExecId,
          },
          {
            action: "app.exec.output",
            stream: "stderr",
          }
        )

        // 4. Audit log — pino + table audit_log (queryable via /audit).
        startMs = Date.now()
        log.info(
          {
            userId,
            appId,
            containerId,
            sessionId: sessionExecId,
            mode: requestedMode,
            writeEnabled,
          },
          "exec.start"
        )
        try {
          await insertAuditEntry(db, {
            user_id: userId,
            action: "app.exec.start",
            target_type: "app",
            target_id: appId,
            metadata: JSON.stringify({
              container_id: containerId,
              session_id: sessionExecId,
              cols,
              rows,
              mode: requestedMode,
              write_enabled: writeEnabled,
              open_proof: "authenticated_session_cookie",
              write_proof: writeProof,
            }),
            created_at: new Date(),
          })
        } catch (err) {
          log.warn(
            { err: (err as Error).message, userId, appId },
            "exec.audit_log_failed"
          )
        }

        // 5. Open gRPC bidi stream
        // The socket may have closed during authorization or audit logging.
        if (closed) return
        const agent = getSharedAgent()
        execSession = agent.containerExec()

        // 6. Set timers
        resetIdle()
        absoluteTimer = setTimeout(() => {
          log.info({ userId, appId, containerId }, "exec.absolute_timeout")
          closeSession(ws, 1001, "session timeout")
        }, ABSOLUTE_TIMEOUT_MS)

        // 7. Start frame
        execSession.send(buildStartFrame(containerId, cols, rows))

        // 8. Pump gRPC frames → WS (async loop)
        void (async () => {
          try {
            for await (const frame of execSession!.events) {
              if (closed) break
              resetIdle()

              if (frame.ready) {
                ws.send(JSON.stringify({ type: "ready" }))
              } else if (frame.stdout && frame.stdout.byteLength > 0) {
                stdoutAuditor?.feed(frame.stdout)
                // Send raw binary — xterm.js reads it directly.
                // Cast: proto generates Uint8Array<ArrayBufferLike>, Bun WS expects Uint8Array<ArrayBuffer>.
                ws.send(frame.stdout as Uint8Array<ArrayBuffer>)
              } else if (frame.stderr && frame.stderr.byteLength > 0) {
                stderrAuditor?.feed(frame.stderr)
                // In TTY mode this rarely fires; forward as binary anyway.
                ws.send(frame.stderr as Uint8Array<ArrayBuffer>)
              } else if (frame.exit) {
                const code = frame.exit.code
                ws.send(JSON.stringify({ type: "exit", code }))
                closeSession(ws, 1000, "exit", code)
                return
              }
            }
          } catch (err) {
            if (!closed) {
              const msg =
                err instanceof Error ? err.message : "gRPC stream error"
              log.error({ err, userId, appId, containerId }, "exec.grpc_error")
              try {
                ws.send(JSON.stringify({ type: "error", message: msg }))
              } catch {
                /* ignore */
              }
              closeSession(ws, 1011, "internal error")
            }
          }
        })()
      },

      onMessage(msg, ws) {
        if (closed || !execSession) return
        resetIdle()

        const data = msg.data

        // Binary → stdin
        if (data instanceof ArrayBuffer || data instanceof Uint8Array) {
          if (!writeEnabled) {
            try {
              ws.send(
                JSON.stringify({
                  type: "error",
                  message: "Session is read-only",
                })
              )
            } catch {
              /* ignore */
            }
            return
          }
          const bytes =
            data instanceof ArrayBuffer ? new Uint8Array(data) : data
          commandAuditor?.feed(bytes)
          execSession.send({ stdin: bytes })
          return
        }

        // Text → JSON control frame
        if (typeof data === "string") {
          try {
            const parsed = JSON.parse(data) as unknown
            if (
              typeof parsed === "object" &&
              parsed !== null &&
              (parsed as { type?: unknown }).type === "resize"
            ) {
              const { cols: c, rows: r } = parsed as {
                cols?: unknown
                rows?: unknown
              }
              if (typeof c === "number" && typeof r === "number") {
                execSession.send({
                  resize: { cols: Math.max(1, c), rows: Math.max(1, r) },
                })
              }
            }
          } catch {
            // Ignore malformed JSON
          }
        }
      },

      onClose() {
        closeSession(null, 1000, "client closed")
      },
    }
  })
)
