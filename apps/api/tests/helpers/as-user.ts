// SPDX-License-Identifier: AGPL-3.0-only
import { Hono } from "hono"
import type { AuthUser } from "../../src/auth/middleware"

/** Serves a router as app.ts does: behind an authenticated browser session. */
export function asUser(router: Hono, id = "user-1"): Hono {
  const user: AuthUser = {
    id,
    email: `${id}@example.test`,
    display_name: id,
    session_id: "session-1",
  }
  const app = new Hono<{ Variables: { user: AuthUser } }>()
  app.use("*", async (c, next) => {
    c.set("user", user)
    await next()
  })
  app.route("/", router)
  return app as unknown as Hono
}
