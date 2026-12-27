// SPDX-License-Identifier: AGPL-3.0-only
import { createConnection } from "node:net"
import { Hono } from "hono"
import { z } from "zod"
import type { Db } from "@ploydok/db"
import { requireInstanceAdmin } from "../auth/instance-admin"
import type { AuthUser } from "../auth/middleware"

const version = z.string().regex(/^\d{1,10}\.\d{1,10}\.\d{1,10}$/)
const action = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("check") }),
  z.strictObject({ action: z.literal("install"), version }),
  z.strictObject({ action: z.literal("auto"), enabled: z.boolean() }),
])
const receipt = z.object({
  current: version,
  previous: version.nullable(),
  latest: version.nullable(),
  target: version.nullable(),
  checkedAt: z.iso.datetime().nullable(),
  changes: z.array(z.string().max(320)).max(6),
  phase: z.enum([
    "idle",
    "checking",
    "preparing",
    "ready",
    "installing",
    "failed",
  ]),
  reason: z.enum(["busy", "check", "prepare", "install"]).nullable(),
  auto: z.boolean(),
})

function hostRequest(command: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ path: "/run/ploydok/updates.sock" })
    let response = ""
    socket.setEncoding("utf8")
    socket.setTimeout(5000, () => socket.destroy(new Error("timeout")))
    socket.on("connect", () => socket.write(command + "\n"))
    socket.on("error", reject)
    socket.on("data", (chunk: string) => {
      response += chunk
      if (response.length > 16384)
        socket.destroy(new Error("oversized response"))
    })
    socket.on("end", () => {
      try {
        resolve(JSON.parse(response))
      } catch {
        reject(new Error("invalid response"))
      }
    })
  })
}

export function createServerUpdatesRouter(db: Db, request = hostRequest) {
  const router = new Hono<{ Variables: { user?: AuthUser } }>()
  router.use("*", requireInstanceAdmin(db))
  router.use("*", async (c, next) => {
    const user = c.get("user")
    if (
      !user?.session_id ||
      user.pat_id ||
      user.token_kind ||
      user.token_scopes
    ) {
      return c.json({ error: "session_required" }, 403)
    }
    c.header("Cache-Control", "no-store")
    await next()
  })
  router.on(["GET", "POST"], "/", async (c) => {
    let command = "status"
    if (c.req.method === "POST") {
      const parsed = action.safeParse(await c.req.json().catch(() => null))
      if (!parsed.success) return c.json({ error: "invalid_action" }, 400)
      const input = parsed.data
      switch (input.action) {
        case "auto":
          command = input.enabled ? "auto on" : "auto off"
          break
        case "install":
          command = "install " + input.version
          break
        case "check":
          command = "check"
          break
      }
    }
    try {
      const result = await request(command)
      if (
        z.object({ error: z.literal("not_ready") }).safeParse(result).success
      ) {
        return c.json({ error: "not_ready" }, 409)
      }
      return c.json({ available: true, ...receipt.parse(result) })
    } catch (error) {
      if (
        command === "status" &&
        (error as NodeJS.ErrnoException)?.code === "ENOENT"
      ) {
        return c.json({ available: false })
      }
      return c.json({ error: "update_service_unavailable" }, 503)
    }
  })
  return router
}
