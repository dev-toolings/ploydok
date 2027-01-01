// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "bun:test"
import { Hono } from "hono"
import type { Db } from "@ploydok/db"
import type { AuthUser } from "../../src/auth/middleware"
import { createAppsRouter } from "../../src/routes/apps"

type OrgRole = "owner" | "admin" | "member"

function client(role: OrgRole) {
  const chain = {
    from: () => chain,
    innerJoin: () => chain,
    where: () => chain,
    limit: async () =>
      role === "member" ? [] : [{ app: { id: "app-a", container_id: null } }],
  }
  const db = {
    select: () => chain,
  } as unknown as Db
  const app = new Hono<{ Variables: { user: AuthUser } }>()
  app.use("*", async (c, next) => {
    c.set("user", {
      id: "caller",
      email: "test@example.invalid",
      display_name: "Test",
      session_id: "test",
    })
    await next()
  })
  app.route("/apps", createAppsRouter(db))
  return app
}

describe("admin deploy gate", () => {
  it("lets an admin through the deploy ownership gate", async () => {
    const response = await client("admin").request("/apps/app-a/deploy", {
      method: "POST",
    })

    expect(response.status).not.toBe(404)
  })

  it("keeps members read-only on deploy", async () => {
    const response = await client("member").request("/apps/app-a/deploy", {
      method: "POST",
    })

    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({
      error: { code: "NOT_FOUND", message: "App not found" },
    })
  })
})
