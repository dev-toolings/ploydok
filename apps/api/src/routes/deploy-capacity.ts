// SPDX-License-Identifier: AGPL-3.0-only
import type { Db } from "@ploydok/db"
import { Hono } from "hono"
import { z } from "zod"
import {
  requireAdminSession,
  requireInstanceAdmin,
} from "../auth/instance-admin"
import type { AuthUser } from "../auth/middleware"
import { DEPLOY_CAPACITY, type DeployCapacity } from "../worker/deploy-capacity"

const settings = z.strictObject({
  override: z
    .number()
    .int()
    .min(DEPLOY_CAPACITY.min)
    .max(DEPLOY_CAPACITY.max)
    .nullable(),
})

export function createDeployCapacityRouter(
  db: Db,
  capacity: Pick<DeployCapacity, "status" | "sync">
) {
  const router = new Hono<{ Variables: { user?: AuthUser } }>()
  router.use("*", requireInstanceAdmin(db))
  router.use("*", requireAdminSession)
  router.get("/", async (c) => c.json(await capacity.status()))
  router.post("/", async (c) => {
    const input = settings.safeParse(await c.req.json().catch(() => null))
    if (!input.success) return c.json({ error: "invalid_capacity" }, 400)
    return c.json(await capacity.sync(input.data.override))
  })
  return router
}
