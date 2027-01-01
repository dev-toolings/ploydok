// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from "bun:test"
import { Hono } from "hono"
import type { Db } from "@ploydok/db"
import type { AuthUser } from "../../src/auth/middleware"
import { createDeployCapacityRouter } from "../../src/routes/deploy-capacity"

function fixture(admin = true, user: Partial<AuthUser> | null = {}) {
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
  const calls: Array<number | null | "read"> = []
  const state = {
    limit: 2,
    override: null,
    active: 0,
    waiting: 0,
    min: 1,
    max: 16,
    recommended: 2,
    host: { cpus: 3, totalMiB: 3915, availableMiB: 2636, load: 0.44 },
  } as const
  app.route(
    "/admin/deploy-capacity",
    createDeployCapacityRouter(db, {
      async status() {
        calls.push("read")
        return state
      },
      async sync(override) {
        calls.push(override!)
        return {
          ...state,
          override: override ?? null,
          limit: override ?? state.recommended,
        }
      },
    })
  )
  return {
    calls,
    send: (body?: unknown) =>
      app.request(
        "/admin/deploy-capacity",
        body === undefined
          ? {}
          : {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            }
      ),
  }
}

test("reading capacity and changing it require a browser session and instance admin", async () => {
  for (const [client, status] of [
    [fixture(true, null), 401],
    [fixture(false), 403],
    [fixture(true, { pat_id: "id" }), 403],
    [fixture(true, { token_kind: "mcp" }), 403],
    [fixture(true, { token_scopes: [] }), 403],
    [fixture(true, { session_id: "" }), 403],
  ] as const) {
    expect((await client.send()).status).toBe(status)
    expect((await client.send({ override: 3 })).status).toBe(status)
    expect(client.calls).toEqual([])
  }
})

test("only explicit null or an in-range integer can change the server limit", async () => {
  const { calls, send } = fixture()
  for (const body of [
    null,
    {},
    { override: 0 },
    { override: "2" },
    { override: 1.5 },
    { override: 17 },
    { override: 2, max: 100 },
  ]) {
    expect((await send(body)).status).toBe(400)
  }
  expect(calls).toEqual([])
  const res = await send()
  expect(res.headers.get("cache-control")).toBe("no-store")
  expect(await res.json()).toMatchObject({ override: null, limit: 2 })
  for (const override of [1, 16, null]) {
    const saved = await send({ override })
    expect(saved.status).toBe(200)
    expect(await saved.json()).toMatchObject({ override, limit: override ?? 2 })
  }
  expect(calls).toEqual(["read", 1, 16, null])
})
