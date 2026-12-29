// SPDX-License-Identifier: AGPL-3.0-only
import { Hono } from "hono"
import { z } from "zod"
import { eq } from "drizzle-orm"
import { cloudflare_connections, type Db } from "@ploydok/db"
import {
  CloudflareConnectionSchema,
  CloudflareDnsTypeSchema,
  CloudflareIdSchema,
  CloudflareRecordSchema,
  type CloudflareDnsRecord,
} from "@ploydok/shared"
import { requireRole } from "../auth/require-role"
import { requireScope } from "../auth/require-scope"
import type { AuthUser } from "../auth/middleware"
import {
  CloudflareClient,
  CloudflareError,
  type CloudflareFetch,
} from "../cloudflare/client"
import {
  assertZoneHost,
  checkConnection,
  cloudflareInput,
  connectionUsage,
  getOrgCloudflareConnection,
  saveConnection,
  workspaceClient,
} from "../cloudflare/connection"
import { createTunnelRouter, type TunnelRuntime } from "./cloudflare-tunnels"

export type CloudflareEnv = {
  Variables: {
    user: AuthUser
    org_id: string
    membership_role: "owner" | "member"
  }
}

export function createCloudflareRouter(
  db: Db,
  options: {
    fetchFn?: CloudflareFetch
    runtime?: TunnelRuntime
  } = {}
) {
  const router = new Hono<CloudflareEnv>()
  const base = "/:orgSlug/cloudflare"
  const write = requireRole(db, ["owner"])
  const fetchFn = options.fetchFn
  router.use(base + "/*", requireScope("admin:*"), write, async (c, next) => {
    c.header("Cache-Control", "no-store")
    await next()
  })
  router.onError((error, c) => {
    if (error instanceof CloudflareError) {
      return c.json(
        { error: { code: error.code, message: error.code } },
        error.status
      )
    }
    return c.json(
      {
        error: {
          code: "CF_UNAVAILABLE",
          message: "Cloudflare operation failed",
        },
      },
      502
    )
  })

  router.get(base + "/connection", async (c) => {
    const row = await getOrgCloudflareConnection(db, c.get("org_id"))
    return c.json({
      connected: !!row,
      accountId: row?.account_id ?? null,
      updatedAt: row?.updated_at.toISOString() ?? null,
    })
  })

  router.on(["POST", "PUT"], base + "/connection", async (c) => {
    const input = cloudflareInput(
      CloudflareConnectionSchema,
      await c.req.json().catch(() => null)
    )
    const result = await checkConnection(
      new CloudflareClient(input.api_token, fetchFn),
      input.account_id
    )
    if (c.req.method === "PUT") {
      await saveConnection(
        db,
        c.get("org_id"),
        c.get("user").id,
        input.api_token,
        result
      )
    }
    return c.json(result)
  })

  router.delete(base + "/connection", async (c) => {
    const connection = await getOrgCloudflareConnection(db, c.get("org_id"))
    if (connection) {
      const usage = await connectionUsage(db, connection.id)
      if (usage.sites.length || usage.tunnels.length)
        throw new CloudflareError("CF_IN_USE", 409)
      await db
        .delete(cloudflare_connections)
        .where(eq(cloudflare_connections.id, connection.id))
    }
    return c.json({ ok: true })
  })

  router.get(base + "/zones", async (c) => {
    const { client, connection } = await workspaceClient(
      db,
      c.get("org_id"),
      fetchFn
    )
    return c.json({ zones: await client.listZones(connection.account_id) })
  })

  const records = base + "/zones/:zoneId/records"
  router.get(records, async (c) => {
    const zoneId = cloudflareInput(CloudflareIdSchema, c.req.param("zoneId"))
    const { client, connection } = await workspaceClient(
      db,
      c.get("org_id"),
      fetchFn
    )
    await client.getZone(zoneId, connection.account_id)
    return c.json({ records: await client.listRecords(zoneId) })
  })

  router.post(records, async (c) => {
    const zoneId = cloudflareInput(CloudflareIdSchema, c.req.param("zoneId"))
    const data = cloudflareInput(
      CloudflareRecordSchema,
      await c.req.json().catch(() => null)
    )
    const { client, connection } = await workspaceClient(
      db,
      c.get("org_id"),
      fetchFn
    )
    assertZoneHost(
      await client.getZone(zoneId, connection.account_id),
      data.name
    )
    const sameName = await client.listRecords(zoneId, data.name)
    if (
      sameName.some(
        (item) =>
          item.type === "CNAME" ||
          data.type === "CNAME" ||
          (item.type === data.type && item.content === data.content)
      )
    ) {
      throw new CloudflareError("CF_DNS_CONFLICT", 409)
    }
    return c.json({ id: await client.writeRecord(zoneId, data) }, 201)
  })

  router.on(["PATCH", "DELETE"], records + "/:recordId", async (c) => {
    const zoneId = cloudflareInput(CloudflareIdSchema, c.req.param("zoneId"))
    const id = cloudflareInput(CloudflareIdSchema, c.req.param("recordId"))
    const body = await c.req.json().catch(() => null)
    const check = cloudflareInput(
      z.object({
        confirm: z.string().min(1),
        modified_on: z.string().min(1),
      }),
      body
    )
    const { client, connection } = await workspaceClient(
      db,
      c.get("org_id"),
      fetchFn
    )
    const zone = await client.getZone(zoneId, connection.account_id)
    const { result: current } = await client.request<CloudflareDnsRecord>(
      `/zones/${zoneId}/dns_records/${id}`
    )
    if (
      current.id !== id ||
      current.name !== check.confirm ||
      current.modified_on !== check.modified_on ||
      !CloudflareDnsTypeSchema.safeParse(current.type).success
    ) {
      throw new CloudflareError("CF_CHANGED", 409)
    }
    assertZoneHost(zone, current.name)
    if (c.req.method === "DELETE") {
      await client.deleteRecord(zoneId, id)
    } else {
      const record = cloudflareInput(CloudflareRecordSchema, body?.record)
      assertZoneHost(zone, record.name)
      if (current.type !== record.type)
        throw new CloudflareError("CF_DNS_CONFLICT", 409)
      await client.writeRecord(zoneId, record, id)
    }
    return c.json({ ok: true })
  })

  router.route(base, createTunnelRouter(db, options))
  return router
}
