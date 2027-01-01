// SPDX-License-Identifier: AGPL-3.0-only
//
// Tests for WebSocket log streaming endpoints (M3.2).
//
// Full WebSocket handshake tests require a live Bun server with the
// `websocket` handler registered — that requires integration test infra
// (real DB, real JWT).  Here we focus on:
//   1. The wsRouter stub responses when auth is missing (HTTP-level test
//      before upgrade — Hono will respond with a non-101 when the WS
//      upgrade middleware cannot proceed).
//   2. Smoke: wsRouter is exported and has the expected routes registered.
//   3. Build authorization rejects another app's build before log delivery.
//
// End-to-end WS tests (replay + live stream) live in the log-bus.test.ts
// which tests the LogBus independently, and in future E2E Playwright specs.

import { describe, it, expect, mock, spyOn } from "bun:test"
import * as database from "@ploydok/db"
import * as queries from "@ploydok/db/queries"
import type { BunWebSocketData } from "hono/bun"
import { WSContext } from "hono/ws"
import { ACCESS_COOKIE, signAccessToken } from "../../src/auth/jwt"
import { logBus } from "../../src/worker/log-bus"
import * as singletons from "../../src/debug/singletons"
import type { Agent } from "../../src/agent"

const ownerQuery = {
  from: () => ownerQuery,
  innerJoin: () => ownerQuery,
  where: () => ownerQuery,
  limit: async () => [{ id: "owned-project" }],
}
const wsSession = {
  id: "session-1",
  user_id: "owner",
  revoked_at: null as Date | null,
  expires_at: new Date(Date.now() + 60_000),
}
const sessionQuery = {
  from: () => sessionQuery,
  innerJoin: () => sessionQuery,
  where: () => sessionQuery,
  limit: async () => [wsSession],
}
mock.module("@ploydok/db", () => ({
  ...database,
  createDb: () => ({
    select: () => ({
      from: (table: unknown) =>
        table === database.sessions ? sessionQuery : ownerQuery,
    }),
  }),
}))

const { wsRouter } = await import("../../src/routes/ws")

const wsEnv = { server: { upgrade: () => false } }

// ---------------------------------------------------------------------------
// Smoke: router is a Hono instance with the right shape
// ---------------------------------------------------------------------------

describe("wsRouter shape", () => {
  it("is exported and has a fetch function (Hono)", () => {
    expect(typeof wsRouter.fetch).toBe("function")
  })

  it("responds to unknown routes with 404", async () => {
    const res = await wsRouter.fetch(
      new Request("http://localhost/apps/x/unknown-route"),
      wsEnv
    )
    expect(res.status).toBe(404)
  })
})

// ---------------------------------------------------------------------------
// Auth rejection: requests without a valid cookie must not successfully
// upgrade (Bun will respond non-101).  Without a real Bun server that
// registered `websocket:`, the upgrade middleware falls back to a regular
// HTTP response. We assert it does NOT return 200 or 101 for unauthenticated
// plain HTTP GETs (i.e. no Upgrade header), which exercises the auth path.
// ---------------------------------------------------------------------------

describe("wsRouter auth", () => {
  it("ends a service stream on task exit so reconnect resolves the new replica", async () => {
    const row: Pick<queries.ServiceRow, "id" | "runtime_mode" | "container_ids" | "swarm_service_names"> = {
      id: "s1", runtime_mode: "swarm", container_ids: [], swarm_service_names: ["search"],
    }
    const service = spyOn(queries, "getServiceForUser").mockResolvedValue(row as queries.ServiceRow)
    let task = "old"
    const streamed: string[] = []
    const agent = spyOn(singletons, "getSharedAgent").mockReturnValue({
      listContainers: async () => ({ containers: [{
        id: task, name: `search.1.${task}`, kind: "service", serviceId: "s1",
        appId: "s1", status: "running",
      }] }),
      containerLogs: async function* ({ containerId }: { containerId: string }) {
        streamed.push(containerId)
        yield { line: "test line", stream: "stdout", timestamp: "2026-01-01T00:00:00Z" }
      },
    } as unknown as Agent)
    try {
      wsSession.user_id = "member"
      wsSession.revoked_at = null
      const token = await signAccessToken({
        userId: "member", email: "member@example.test", sessionId: "session-1",
      })
      for (task of ["old", "new"]) {
        const close = mock(() => {})
        const ws = new WSContext({ send: () => {}, close, readyState: 1 })
        let events: BunWebSocketData["events"] | undefined
        await wsRouter.fetch(
          new Request("http://localhost/services/s1/logs", {
            headers: { upgrade: "websocket", cookie: `${ACCESS_COOKIE}=${token}` },
          }),
          { server: { upgrade: (_req: Request, opts: { data: BunWebSocketData }) => {
            events = opts.data.events
            return false
          } } }
        )
        try {
          await events!.onOpen!(new Event("open"), ws)
          await new Promise<void>((done) => setImmediate(done))
          expect(close).toHaveBeenCalledWith(1000, "container log stream ended")
        } finally {
          events?.onClose?.(new CloseEvent("close"), ws)
        }
      }
      expect(streamed).toEqual(["old", "new"])
    } finally {
      agent.mockRestore()
      service.mockRestore()
    }
  })

  it("refuses a build belonging to another app before replaying or subscribing", async () => {
    const foreignBuild = {
      id: "foreign-build",
      app_id: "other-app",
      status: "building" as const,
    }
    const buildQuery = spyOn(queries, "getBuildForApp").mockImplementation(
      async (_db, buildId, appId) =>
        foreignBuild.id === buildId && foreignBuild.app_id === appId
          ? foreignBuild
          : null
    )
    const replay = spyOn(logBus, "replay")
    const subscribe = spyOn(logBus, "subscribe")
    const close = mock(() => {})
    const send = mock(() => {})
    let events: BunWebSocketData["events"] | undefined
    const ws = new WSContext({ send, close, readyState: 1 })

    try {
      wsSession.user_id = "owner"
      wsSession.revoked_at = null
      const token = await signAccessToken({
        userId: "owner",
        email: "owner@example.test",
        sessionId: "session-1",
      })
      await wsRouter.fetch(
        new Request("http://localhost/apps/owned-app/build/foreign-build", {
          headers: { upgrade: "websocket", cookie: `${ACCESS_COOKIE}=${token}` },
        }),
        {
          server: {
            upgrade: (_request: Request, options: { data: BunWebSocketData }) => {
              events = options.data.events
              return false
            },
          },
        }
      )
      expect(events?.onOpen).toBeDefined()
      await events!.onOpen!(new Event("open"), ws)

      expect(close).toHaveBeenCalledWith(4001, "unauthorized")
      expect(buildQuery).toHaveBeenCalledWith(
        expect.anything(),
        foreignBuild.id,
        "owned-app"
      )
      expect(send).not.toHaveBeenCalled()
      expect(replay).not.toHaveBeenCalled()
      expect(subscribe).not.toHaveBeenCalled()
    } finally {
      events?.onClose?.(new CloseEvent("close"), ws)
      buildQuery.mockRestore()
      replay.mockRestore()
      subscribe.mockRestore()
    }
  })

  it("rejects a revoked session with 401 before upgrade", async () => {
    wsSession.user_id = "owner"
    wsSession.revoked_at = new Date()
    const token = await signAccessToken({
      userId: "owner",
      email: "owner@example.test",
      sessionId: "session-1",
    })
    const res = await wsRouter.fetch(
      new Request("http://localhost/apps/owned-app/logs", {
        headers: {
          upgrade: "websocket",
          cookie: `${ACCESS_COOKIE}=${token}`,
        },
      }),
      wsEnv
    )
    expect(res.status).toBe(401)
    wsSession.revoked_at = null
  })

  it("/apps/:id/build/:buildId — plain GET without cookie returns non-200", async () => {
    const res = await wsRouter.fetch(
      new Request("http://localhost/apps/app-1/build/build-1"),
      wsEnv
    )
    // Without a valid JWT cookie the endpoint should either 401 or
    // perform a WebSocket upgrade (101).  Since there is no live Bun
    // server backing this test, the upgrade middleware internally calls
    // server.upgrade() which fails gracefully — Hono/Bun returns a
    // 426 Upgrade Required or the handler's fallback.
    // We just assert it is NOT a plain 200 success (which would be wrong).
    expect(res.status).not.toBe(200)
  })

  it("/apps/:id/logs — plain GET without cookie returns non-200", async () => {
    const res = await wsRouter.fetch(
      new Request("http://localhost/apps/app-1/logs"),
      wsEnv
    )
    expect(res.status).not.toBe(200)
  })

  it("/databases/:id/logs — plain GET without cookie returns non-200", async () => {
    const res = await wsRouter.fetch(
      new Request("http://localhost/databases/db-1/logs"),
      wsEnv
    )
    expect(res.status).not.toBe(200)
  })

  it("/services/:id/logs — plain GET without cookie returns non-200", async () => {
    const res = await wsRouter.fetch(
      new Request("http://localhost/services/svc-1/logs"),
      wsEnv
    )
    expect(res.status).not.toBe(200)
  })
})

// ---------------------------------------------------------------------------
// wsHandler exported for Bun.serve
// ---------------------------------------------------------------------------

describe("wsHandler", () => {
  it("wsHandler is exported and is an object (BunWebSocket handler)", async () => {
    const { wsHandler } = await import("../../src/routes/ws")
    expect(typeof wsHandler).toBe("object")
    expect(wsHandler).not.toBeNull()
  })
})
