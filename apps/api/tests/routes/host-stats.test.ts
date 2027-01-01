// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test, mock } from "bun:test"
import { Hono } from "hono"
import { HostStatsResponse } from "@ploydok/agent-proto"
import type { Db } from "@ploydok/db"
import type { AuthUser } from "../../src/auth/middleware"
import { HostStatsLive } from "../../src/observability/host-stats-live"
import { EventBus } from "../../src/worker/event-bus"

let agentCalls = 0
let containerMemory: HostStatsResponse["containerMemory"]
mock.module("../../src/debug/singletons", () => ({
  getSharedAgent: () => ({
    hostStats: async (_request: unknown, timeout: number) => {
      expect(timeout).toBe(5000)
      agentCalls++
      return HostStatsResponse.create({
        cpuCount: 8,
        memTotalBytes: 1000,
        memAvailableBytes: 600,
        containerMemory,
      })
    },
  }),
}))
const { createHostStatsRouter } = await import("../../src/routes/host-stats")

function fixture(admin = true, authenticated = true) {
  let now = 1000
  let starts = 0
  let stops = 0
  let checks = 0
  const live = new HostStatsLive({
    fetch: async () => HostStatsResponse.create({ cpuCount: 4 }),
    bus: new EventBus(),
    now: () => now,
    schedule: () => {
      starts++
      return () => {
        stops++
      }
    },
    warn: () => {},
  })
  const db = {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => {
            checks++
            return [{ is_instance_admin: admin }]
          },
        }),
      }),
    }),
  } as unknown as Db
  const app = new Hono<{ Variables: { user?: AuthUser } }>()
  app.use("*", async (c, next) => {
    if (authenticated)
      c.set("user", {
        id: "u1",
        email: "owner@example.test",
        display_name: "Owner",
        session_id: "s1",
      })
    await next()
  })
  app.route("/host-stats", createHostStatsRouter(db, live))
  const watch = (method: string, body: unknown = { clientId: "client-01" }) =>
    app.request("/host-stats/watch", {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  return {
    app,
    live,
    watch,
    setNow: (value: number) => {
      now = value
    },
    counts: () => ({ starts, stops, checks }),
  }
}

test("watch and GET require authentication and instance admin", async () => {
  for (const [admin, authenticated, expected] of [
    [true, false, 401],
    [false, true, 403],
  ] as const) {
    const f = fixture(admin, authenticated)
    for (const method of ["POST", "DELETE"]) {
      const response = await f.watch(method)
      expect(response.status).toBe(expected)
      if (expected === 403)
        expect(await response.json()).toEqual({ error: "admin_required" })
    }
    expect((await f.app.request("/host-stats")).status).toBe(expected)
    expect(f.counts().starts).toBe(0)
    if (!authenticated) expect(f.counts().checks).toBe(0)
  }
})

test("org owner who is not instance admin cannot read host stats", async () => {
  const f = fixture(false, true)
  expect((await f.app.request("/host-stats")).status).toBe(403)
  expect(await (await f.app.request("/host-stats")).json()).toEqual({
    error: "admin_required",
  })
  expect((await f.watch("POST")).status).toBe(403)
})

test("instance admin watch validates both methods and renews/releases the lease", async () => {
  const f = fixture()
  for (const method of ["POST", "DELETE"]) {
    for (const body of [
      {},
      { clientId: "short" },
      { clientId: "x".repeat(65) },
      { clientId: 123 },
    ]) {
      expect((await f.watch(method, body)).status).toBe(400)
    }
    expect(
      (await f.app.request("/host-stats/watch", { method, body: "{" })).status
    ).toBe(400)
  }
  expect(f.counts().starts).toBe(0)
  const response = await f.watch("POST")
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ intervalMs: 2000, leaseMs: 45000 })
  expect((await f.watch("POST")).status).toBe(200)
  expect(f.counts().starts).toBe(1)
  const released = await f.watch("DELETE")
  expect(released.status).toBe(204)
  expect(await released.text()).toBe("")
  expect(f.counts().stops).toBe(1)
})

test("GET serves a fresh collector body and falls back to the agent after 3 seconds", async () => {
  agentCalls = 0
  const f = fixture()
  expect(
    (
      (await (await f.app.request("/host-stats")).json()) as {
        cpu_count: number
      }
    ).cpu_count
  ).toBe(8)
  expect(agentCalls).toBe(1)
  await f.watch("POST")
  await f.live.tick()
  expect(await (await f.app.request("/host-stats")).json()).toEqual(
    f.live.freshSnapshot()
  )
  expect(agentCalls).toBe(1)
  f.setNow(4000)
  expect(
    (
      (await (await f.app.request("/host-stats")).json()) as {
        cpu_count: number
      }
    ).cpu_count
  ).toBe(8)
  expect(agentCalls).toBe(2)
  await f.watch("DELETE")
})

test("the memory detail names each resource and is kept for instance admins", async () => {
  const request = (admin: boolean) => {
    const db = {
      select: (fields: Record<string, unknown>) => ({
        from: () =>
          "is_instance_admin" in fields
            ? { where: () => ({ limit: async () => [{ is_instance_admin: admin }] }) }
            : Promise.resolve([{ id: "App_1", name: "website" }]),
      }),
    } as unknown as Db
    const app = new Hono<{ Variables: { user?: AuthUser } }>()
    app.use("*", async (c, next) => {
      c.set("user", { id: "u1" } as AuthUser)
      await next()
    })
    app.route("/host-stats", createHostStatsRouter(db))
    return app.request("/host-stats/memory")
  }
  expect((await request(false)).status).toBe(403)
  expect(await (await request(true)).json()).toEqual({
    usedBytes: 400,
    totalBytes: 1000,
    items: null,
  })
  const item = (owner: string, resourceId: string, name: string, bytes: number) => ({
    owner, kind: owner, resourceId, name, bytes, count: 1,
  })
  containerMemory = {
    appsBytes: 100,
    platformBytes: 50,
    items: [
      item("apps", "App_1", "ploydok-app-website-app1", 100),
      item("platform", "", "ploydok_api", 50),
    ],
  }
  const { items } = (await (await request(true)).json()) as {
    items: { name: string; kind: string; bytes: number }[]
  }
  expect(items.map(({ name, kind, bytes }) => [name, kind, bytes])).toEqual([
    ["", "rest", 250],
    ["website", "apps", 100],
    ["ploydok_api", "platform", 50],
  ])
})
