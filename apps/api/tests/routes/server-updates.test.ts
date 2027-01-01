// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from "bun:test"
import { Hono } from "hono"
import type { Db } from "@ploydok/db"
import type { AuthUser } from "../../src/auth/middleware"
import { createServerUpdatesRouter } from "../../src/routes/server-updates"

const status = {
  current: "0.1.1",
  previous: "0.1.0",
  latest: "0.2.0",
  target: "0.2.0",
  changes: [],
  checkedAt: null,
  auto: false,
  phase: "ready",
  reason: null,
}
function fixture(
  admin = true,
  user: Partial<AuthUser> | null = {},
  result: unknown = status
) {
  const calls: string[] = []
  const query = {
    from: () => query,
    where: () => query,
    limit: () => [{ is_instance_admin: admin }],
  }
  const db = { select: () => query } as unknown as Db
  const app = new Hono<{ Variables: { user?: AuthUser } }>()
  app.use("*", async (c, next) => {
    if (user)
      c.set("user", {
        id: "test",
        session_id: "session",
        email: "",
        display_name: "",
        ...user,
      })
    await next()
  })
  app.route(
    "/admin/server-updates",
    createServerUpdatesRouter(db, async (cmd) => {
      calls.push(cmd)
      if (result instanceof Error) throw result
      return result
    })
  )
  return {
    calls,
    send: (body?: unknown) =>
      app.request(
        "/admin/server-updates",
        body
          ? {
              method: "POST",
              body: JSON.stringify(body),
              headers: { "Content-Type": "application/json" },
            }
          : {}
      ),
  }
}

test("only signed-in instance admins can contact the update service", async () => {
  for (const [client, code] of [
    [fixture(true, null), 401],
    [fixture(false), 403],
    [fixture(true, { pat_id: "id" }), 403],
    [fixture(true, { token_kind: "mcp" }), 403],
    [fixture(true, { session_id: "" }), 403],
  ] as const) {
    expect((await client.send()).status).toBe(code)
    expect((await client.send({ action: "check" })).status).toBe(code)
    expect(client.calls).toEqual([])
  }
})

test("only the four allowlisted verbs reach the socket", async () => {
  const { calls, send } = fixture()
  for (const body of [
    { action: "rollback" },
    { action: "install", version: "0.2.0\ncheck" },
    { action: "auto", enabled: "true" },
    { action: "check", url: "x" },
  ]) {
    expect((await send(body)).status).toBe(400)
  }
  expect(await (await send()).json()).toEqual({ ...status, available: true })
  for (const body of [
    { action: "check" },
    { action: "auto", enabled: true },
    { action: "auto", enabled: false },
    { action: "install", version: "0.2.0" },
  ]) {
    expect((await send(body)).status).toBe(200)
  }
  expect(calls).toEqual([
    "status",
    "check",
    "auto on",
    "auto off",
    "install 0.2.0",
  ])
})

test("a stale confirmation cannot silently apply a different version", async () => {
  const client = fixture(true, {}, { error: "not_ready" })
  expect(
    (await client.send({ action: "install", version: "0.1.2" })).status
  ).toBe(409)
})

test("missing host integration and failing updates have distinct outcomes", async () => {
  const absent = fixture(
    true,
    {},
    Object.assign(new Error("missing"), { code: "ENOENT" })
  )
  expect(await (await absent.send()).json()).toEqual({ available: false })
  expect((await absent.send({ action: "check" })).status).toBe(503)
  expect((await fixture(true, {}, {}).send()).status).toBe(503)
})
