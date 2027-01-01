// SPDX-License-Identifier: AGPL-3.0-only
//
// Unit tests for the standalone container cleanup and the Caddy upstream calls.

import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { stopContainer } from "../../src/worker/runner.js"
import { workerLog } from "../../src/worker/logger.js"

// ---------------------------------------------------------------------------
// Mock Caddy HTTP server (same harness as client.test.ts)
// ---------------------------------------------------------------------------

type Handler = (
  method: string,
  path: string,
  body: unknown
) => { status: number; body: unknown }

let caddyServer: ReturnType<typeof Bun.serve> | null = null
let caddyHandler: Handler = () => ({ status: 200, body: null })

function startCaddyServer(): string {
  caddyServer = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url)
      return req.text().then((text) => {
        let body: unknown = null
        try {
          body = text ? JSON.parse(text) : null
        } catch {
          body = text
        }
        const result = caddyHandler(req.method, url.pathname, body)
        return new Response(
          result.body !== null ? JSON.stringify(result.body) : "",
          {
            status: result.status,
            headers: { "Content-Type": "application/json" },
          }
        )
      })
    },
  })
  return `http://127.0.0.1:${caddyServer.port}`
}

function stopCaddyServer(): void {
  caddyServer?.stop(true)
  caddyServer = null
}

// ---------------------------------------------------------------------------
// CaddyClient.setUpstream / getUpstream / removeUpstream (via HTTP mock)
// ---------------------------------------------------------------------------

describe("CaddyClient upstream methods (M3.3)", () => {
  let baseUrl: string

  beforeEach(() => {
    baseUrl = startCaddyServer()
  })

  afterEach(() => {
    stopCaddyServer()
  })

  test("setUpstream calls upsertRoute with correct dial", async () => {
    const { CaddyClient } = await import("../../src/caddy/client.js")
    const client = new CaddyClient(baseUrl)

    const calls: Array<{ method: string; path: string }> = []
    const existingConfig = {
      apps: { http: { servers: { srv0: { listen: [":80"], routes: [] } } } },
    }

    caddyHandler = (method, path) => {
      calls.push({ method, path })
      if (
        method === "GET" &&
        path === "/config/apps/http/servers/srv0/routes"
      )
        return { status: 200, body: [] }
      if (method === "GET") return { status: 200, body: existingConfig }
      if (method === "PATCH") return { status: 200, body: null }
      return { status: 200, body: null }
    }

    await client.setUpstream("myapp", "myapp.ploydok.local", {
      host: "ploydok-app-myapp-blue",
      port: 3000,
    }, {})

    const patch = calls.find(
      (c) =>
        c.method === "PATCH" &&
        c.path === "/config/apps/http/servers/srv0/routes"
    )
    expect(patch).toBeDefined()
  })

  test("getUpstream returns null when route not found", async () => {
    const { CaddyClient } = await import("../../src/caddy/client.js")
    const client = new CaddyClient(baseUrl)

    caddyHandler = () => ({ status: 404, body: { error: "not found" } })

    const result = await client.getUpstream("nonexistent")
    expect(result).toBeNull()
  })

  test("getUpstream parses existing route", async () => {
    const { CaddyClient } = await import("../../src/caddy/client.js")
    const client = new CaddyClient(baseUrl)

    caddyHandler = () => ({
      status: 200,
      body: {
        "@id": "ploydok-myapp",
        match: [{ host: ["myapp.ploydok.local"] }],
        handle: [
          {
            handler: "reverse_proxy",
            upstreams: [{ dial: "ploydok-app-myapp-blue:3000" }],
          },
        ],
        terminal: true,
      },
    })

    const result = await client.getUpstream("myapp")
    expect(result).toEqual({ host: "ploydok-app-myapp-blue", port: 3000 })
  })

  test("getUpstream throws on unexpected error", async () => {
    const { CaddyClient } = await import("../../src/caddy/client.js")
    const client = new CaddyClient(baseUrl)

    caddyHandler = () => ({ status: 500, body: { error: "internal" } })

    await expect(client.getUpstream("badapp")).rejects.toThrow(
      "CaddyClient.getUpstream failed: 500"
    )
  })

  test("removeUpstream delegates to removeRoute (idempotent)", async () => {
    const { CaddyClient } = await import("../../src/caddy/client.js")
    const client = new CaddyClient(baseUrl)

    const calls: string[] = []
    caddyHandler = (method) => {
      calls.push(method)
      return { status: 200, body: null }
    }

    await client.removeUpstream("myapp")
    expect(calls).toContain("DELETE")
  })
})

// ---------------------------------------------------------------------------
// stopContainer: a silent failure was hiding orphan containers
// ---------------------------------------------------------------------------

describe("stopContainer logs", () => {
  type LogCall = { level: "warn" | "debug"; obj: unknown; msg: string }

  function captureLog(): {
    logs: Array<LogCall>
    restore: () => void
  } {
    const logs: Array<LogCall> = []
    const origWarn = workerLog.warn.bind(workerLog)
    const origDebug = workerLog.debug.bind(workerLog)
    // pino's `log.warn(obj, msg)` shape: we accept both arities.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(workerLog as any).warn = (obj: unknown, msg?: string) => {
      logs.push({ level: "warn", obj, msg: msg ?? "" })
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(workerLog as any).debug = (obj: unknown, msg?: string) => {
      logs.push({ level: "debug", obj, msg: msg ?? "" })
    }
    return {
      logs,
      restore() {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ;(workerLog as any).warn = origWarn
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ;(workerLog as any).debug = origDebug
      },
    }
  }

  /** gRPC `ServiceError`-shaped error, as the agent client surfaces. */
  function grpcErr(code: number, details: string): Error {
    return Object.assign(new Error(details), { code, details, metadata: {} })
  }

  function unaryFailing(err: Error) {
    return (_req: unknown, cb: (err: Error | null, res: unknown) => void) => {
      cb(err, null as never)
      return {} as ReturnType<
        import("@grpc/grpc-js").Client["makeUnaryRequest"]
      >
    }
  }

  function unaryOk(res: unknown) {
    return (_req: unknown, cb: (err: null, res: unknown) => void) => {
      cb(null, res)
      return {} as ReturnType<
        import("@grpc/grpc-js").Client["makeUnaryRequest"]
      >
    }
  }

  test("warns when stop fails with a non-NotFound error (orphan risk)", async () => {
    const cap = captureLog()
    const agent = {
      // 14 = UNAVAILABLE: agent socket dropped during rollback was the
      // exact failure mode that hid the bug from the user.
      containerStop: unaryFailing(grpcErr(14, "agent socket gone")),
      containerRemove: unaryOk({}),
      close() {},
    }
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await stopContainer(agent as any, "ploydok-app-test-blue")
    } finally {
      cap.restore()
    }

    const warns = cap.logs.filter((l) => l.level === "warn")
    expect(warns.length).toBeGreaterThanOrEqual(1)
    expect(warns[0]?.msg).toContain("stop failed")
  })

  test("does NOT warn when stop returns NOT_FOUND (idempotent path)", async () => {
    const cap = captureLog()
    const agent = {
      // 5 = NOT_FOUND
      containerStop: unaryFailing(grpcErr(5, "no such container")),
      containerRemove: unaryFailing(grpcErr(5, "no such container")),
      close() {},
    }
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await stopContainer(agent as any, "ploydok-app-test-blue")
    } finally {
      cap.restore()
    }

    expect(cap.logs.filter((l) => l.level === "warn")).toEqual([])
    expect(
      cap.logs.filter((l) => l.level === "debug").length
    ).toBeGreaterThanOrEqual(1)
  })

  test("warns when remove fails too and surfaces a leftover orphan", async () => {
    const cap = captureLog()
    const agent = {
      containerStop: unaryOk({}),
      // 13 = INTERNAL with arbitrary text (not a NotFound legacy fallback).
      containerRemove: unaryFailing(grpcErr(13, "boom")),
      close() {},
    }
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await stopContainer(agent as any, "ploydok-app-test-green")
    } finally {
      cap.restore()
    }

    const warns = cap.logs.filter((l) => l.level === "warn")
    expect(warns.some((l) => l.msg.includes("remove failed"))).toBe(true)
  })

  test("never throws: the caller must keep going on its catch path", async () => {
    const cap = captureLog()
    const agent = {
      containerStop: unaryFailing(grpcErr(14, "unavailable")),
      containerRemove: unaryFailing(grpcErr(14, "unavailable")),
      close() {},
    }
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await expect(stopContainer(agent as any, "x")).resolves.toBeUndefined()
    } finally {
      cap.restore()
    }
  })

  test("strict mode rejects a failed removal but accepts a missing container", async () => {
    const cap = captureLog()
    const agentWith = (err: Error) => ({
      containerStop: unaryFailing(err),
      containerRemove: unaryFailing(err),
      close() {},
    })
    try {
      await expect(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        stopContainer(agentWith(grpcErr(13, "boom")) as any, "x", true)
      ).rejects.toThrow("boom")
      await expect(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        stopContainer(agentWith(grpcErr(5, "no such container")) as any, "x", true)
      ).resolves.toBeUndefined()
    } finally {
      cap.restore()
    }
  })
})
