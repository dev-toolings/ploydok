// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from "bun:test"
import { CaddyClient } from "../../src/caddy/client"
import {
  requestLogOutput,
  requestServerLogs,
  withRequestId,
  REQUEST_LOGGER,
  REQUEST_LOG_NAME,
} from "../../src/caddy/access-logging"
import type { CaddyConfig } from "../../src/caddy/types"

it("selects only app hosts and keeps credentials redacted", () => {
  const logs = requestServerLogs({}, ["app.example.com"])
  expect(logs).toEqual({
    logger_names: { "app.example.com": [REQUEST_LOGGER] },
    skip_unmapped_hosts: true,
    should_log_credentials: false,
  })
  expect(logs.logger_names["ploydok.example.com"]).toBeUndefined()
  expect(requestLogOutput).toMatchObject({
    writer: { output: "stdout" },
    encoder: { format: "json" },
  })
})
it("preserves a supplied request id and uses the same request header for upstream and log", () => {
  const route = withRequestId({
    handle: [{ handler: "reverse_proxy", upstreams: [{ dial: "app:8080" }] }],
  })
  expect(route.handle?.[0]).toMatchObject({
    handler: "subroute",
    routes: [
      {
        match: [{ header: { "X-Request-Id": null } }],
        handle: [
          {
            handler: "headers",
            request: { set: { "X-Request-Id": ["{http.request.uuid}"] } },
          },
        ],
      },
    ],
  })
  expect(route.handle?.[1]).toEqual({
    handler: "log_append",
    key: "request_id",
    value: "{http.request.header.X-Request-Id}",
  })
  expect(withRequestId(route)).toEqual(route)
})
it("reinstalls logging on all HTTP servers after a base-config restart, preserving control-plane routes", async () => {
  const originalFetch = globalThis.fetch
  const config: CaddyConfig = {
    apps: {
      http: {
        servers: {
          srv0: {
            routes: [
              {
                "@id": "ploydok-a",
                match: [{ host: ["app.example.com"] }],
                handle: [],
              },
              {
                "@id": "control-plane",
                handle: [
                  {
                    handler: "reverse_proxy",
                    upstreams: [{ dial: "web:3000" }],
                  },
                ],
              },
            ],
          },
          srv1: { routes: [] },
        },
      },
    },
  }
  const writes: Array<{ path: string; body: unknown }> = []
  globalThis.fetch = (async (input, options) => {
    const path = new URL(String(input)).pathname
    if (!options?.method) return Response.json(config)
    if (
      (path === "/config/logging" || path.endsWith("/logs")) &&
      options.method !== "POST"
    )
      return new Response(null, { status: 409 })
    writes.push({ path, body: JSON.parse(String(options.body)) })
    return new Response(null, { status: 200 })
  }) as typeof fetch
  try {
    await new CaddyClient("http://caddy.invalid").ensureRequestLogging([
      "app.example.com",
    ])
    expect(
      writes.find((w) => w.path === "/config/logging")?.body
    ).toEqual({
      logs: {
        default: { exclude: [REQUEST_LOG_NAME] },
        [REQUEST_LOGGER]: requestLogOutput,
      },
    })
    for (const server of ["srv0", "srv1"])
      expect(
        writes.some(
          (w) => w.path === `/config/apps/http/servers/${server}/logs`
        )
      ).toBe(true)
    const routes = writes.find((w) => w.path.endsWith("srv0/routes"))
      ?.body as unknown[]
    expect(routes[1]).toEqual(config.apps!.http!.servers!.srv0!.routes![1])
    expect(routes[0]).toMatchObject({
      handle: [{ handler: "subroute" }, { handler: "log_append" }],
    })
  } finally {
    globalThis.fetch = originalFetch
  }
})

it("preserves the default logger and adds its request-log exclusion only once", async () => {
  const originalFetch = globalThis.fetch
  const defaultLog = {
    writer: { output: "file", filename: "/var/log/caddy/runtime.log" },
    level: "DEBUG",
    encoder: { format: "console" },
    exclude: ["admin.api"],
    sampling: { interval: 1000000000, first: 10, thereafter: 5 },
  }
  const otherLog = { writer: { output: "stderr" }, include: ["tls"] }
  const config: CaddyConfig = {
    logging: {
      logs: {
        default: defaultLog,
        other: otherLog,
        [REQUEST_LOGGER]: requestLogOutput,
      },
    },
  }
  const writes: unknown[] = []
  globalThis.fetch = (async (_input, options) => {
    if (!options?.method) return Response.json(config)
    expect(options.method).toBe("POST")
    expect(new URL(String(_input)).pathname).toBe("/config/logging")
    const body = JSON.parse(String(options.body))
    writes.push(body)
    config.logging = body
    return new Response(null, { status: 200 })
  }) as typeof fetch
  try {
    const client = new CaddyClient("http://caddy.invalid")
    await client.ensureRequestLogging([])
    await client.ensureRequestLogging([])
    expect(writes).toEqual([
      {
        logs: {
          default: { ...defaultLog, exclude: ["admin.api", REQUEST_LOG_NAME] },
          other: otherLog,
          [REQUEST_LOGGER]: requestLogOutput,
        },
      },
    ])
    expect(defaultLog.exclude).toEqual(["admin.api"])
  } finally {
    globalThis.fetch = originalFetch
  }
})

it("keeps both concurrent apps and reconciles their routes without reloading Caddy", async () => {
  const originalFetch = globalThis.fetch
  const writes: string[] = []
  const config: CaddyConfig = {
    apps: { http: { servers: { srv0: { routes: [] } } } },
  }
  globalThis.fetch = (async (input, options) => {
    const path = new URL(String(input)).pathname
    const server = config.apps!.http!.servers!.srv0!
    if (!options?.method)
      return Response.json(path.endsWith("/routes") ? server.routes : config)
    writes.push(path)
    if (
      (path === "/config/logging" || path.endsWith("/logs")) &&
      options.method !== "POST"
    )
      return new Response(null, { status: 409 })
    const body = JSON.parse(String(options.body))
    if (path === "/config/logging") config.logging = body
    if (path.endsWith("/logs")) server.logs = body
    if (path.endsWith("/routes")) server.routes = body
    return new Response(null, { status: 200 })
  }) as typeof fetch
  try {
    const client = new CaddyClient("http://caddy.invalid")
    await Promise.all([
      client.upsertRoute({
        appId: "a",
        host: "a.example.com",
        upstream: "a:8080",
      }),
      client.upsertRoute({
        appId: "b",
        host: "b.example.com",
        upstream: "b:8080",
      }),
    ])
    const server = config.apps!.http!.servers!.srv0!
    expect(server.routes).toHaveLength(2)
    expect(Object.keys(server.logs!.logger_names!)).toEqual([
      "a.example.com",
      "b.example.com",
    ])
    expect(config.logging?.logs?.default).toEqual({ exclude: [REQUEST_LOG_NAME] })

    // The admin API returns objects in a different key order. The worker
    // visits both apps each minute, even when neither has been redeployed.
    server.routes = server.routes!.map(({ terminal, ...rest }) => ({
      terminal: terminal!,
      ...rest,
    }))
    const order = server.routes.map((route) => route["@id"])
    const reconcile = () =>
      client.upsertRoute({
        appId: "a",
        host: "a.example.com",
        upstream: "a:8080",
      })
    writes.length = 0
    await reconcile()
    await client.upsertRoute({
      appId: "b",
      host: "b.example.com",
      upstream: "b:8080",
    })
    await client.ensureRequestLogging(["b.example.com", "a.example.com"])
    expect(writes).toEqual([])
    expect(server.routes.map((route) => route["@id"])).toEqual(order)

    delete server.logs!.logger_names!["a.example.com"]
    await reconcile()
    expect(writes).toEqual(["/config/apps/http/servers/srv0/logs"])
    expect(server.logs!.logger_names!["a.example.com"]).toEqual([REQUEST_LOGGER])
  } finally {
    globalThis.fetch = originalFetch
  }
})
