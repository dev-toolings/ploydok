// SPDX-License-Identifier: AGPL-3.0-only
import { Hono, type Context } from "hono"
import { z } from "zod"
import type { Db } from "@ploydok/db"
import { insertAuditEntry } from "@ploydok/db/queries"
import {
  CloudflareConnectionSchema,
  CloudflareDnsTypeSchema,
  CloudflareIdSchema,
  CloudflareOAuthStartSchema,
  CloudflareRecordSchema,
  R2_JURISDICTIONS,
  type CloudflareDnsRecord,
} from "@ploydok/shared"
import { requireRole } from "../auth/require-role"
import { requireScope } from "../auth/require-scope"
import { isInstanceAdmin, requireAdminSession } from "../auth/instance-admin"
import type { AuthUser } from "../auth/middleware"
import { listCloudflareApplications } from "../cloudflare/applications"
import {
  CloudflareClient,
  CloudflareError,
  type CloudflareFetch,
} from "../cloudflare/client"
import {
  accountClient,
  assertZoneHost,
  checkConnection,
  cloudflareInput,
  describeConnection,
  listConnectionZones,
  removeCredentials,
  saveConnection,
  workspaceClient,
} from "../cloudflare/connection"
import {
  getOAuthClientRow,
  redisAuthorizationStore,
  cloudflareRedirectUri,
  startAuthorization,
  type AuthorizationStore,
} from "../cloudflare/oauth"
import { listR2Buckets } from "../cloudflare/r2"
import { childLogger } from "../logger"
import { createTunnelRouter, type TunnelRuntime } from "./cloudflare-tunnels"

export type CloudflareEnv = {
  Variables: {
    user: AuthUser
    org_id: string
    membership_role: "owner" | "admin" | "member"
  }
}

const log = childLogger("cloudflare")

export function cloudflareErrorResponse(error: Error, c: Context) {
  if (error instanceof CloudflareError) {
    return c.json(
      {
        error: {
          code: error.code,
          message: error.code,
          ...(error.redirectUri ? { redirectUri: error.redirectUri } : {}),
        },
      },
      error.status
    )
  }
  if ((error as { code?: string }).code === "QUOTA_EXCEEDED") {
    const quotaErr = error as Error & { body?: unknown }
    return c.json(
      quotaErr.body ?? {
        error: { code: "QUOTA_EXCEEDED", message: error.message },
      },
      402
    )
  }
  // The message of a database or network error can quote its parameters.
  log.error({ path: c.req.path, errorType: error.name }, "Unexpected error")
  return c.json(
    {
      error: {
        code: "CF_UNAVAILABLE",
        message: "Cloudflare operation failed",
      },
    },
    502
  )
}

export function createCloudflareRouter(
  db: Db,
  options: {
    fetchFn?: CloudflareFetch
    runtime?: TunnelRuntime
    store?: AuthorizationStore
  } = {}
) {
  const router = new Hono<CloudflareEnv>()
  const base = "/:orgSlug/cloudflare"
  const write = requireRole(db, ["owner", "admin"])
  const fetchFn = options.fetchFn
  router.use(base + "/*", requireScope("admin:*"), write, async (c, next) => {
    c.header("Cache-Control", "no-store")
    await next()
  })
  router.onError(cloudflareErrorResponse)

  const audit = (
    c: Context<CloudflareEnv>,
    action: string,
    metadata: Record<string, unknown>
  ) =>
    insertAuditEntry(db, {
      user_id: c.get("user").id,
      action,
      target_type: "cloudflare_connection",
      target_id: c.get("org_id"),
      org_id: c.get("org_id"),
      metadata,
      created_at: new Date(),
    })

  router.get(base + "/connection", async (c) => {
    const admin = await isInstanceAdmin(db, c.get("user").id)
    return c.json(await describeConnection(db, c.get("org_id"), admin))
  })

  router.get(base + "/applications", async (c) =>
    c.json({
      applications: await listCloudflareApplications(db, c.get("org_id")),
    })
  )

  router.post(base + "/connection/oauth", requireAdminSession, async (c) => {
    const { features } = cloudflareInput(
      CloudflareOAuthStartSchema,
      await c.req.json().catch(() => null)
    )
    const client = await getOAuthClientRow(db)
    if (!client) throw new CloudflareError("CF_OAUTH_NOT_CONFIGURED", 409)
    const user = c.get("user")
    const redirectUri = cloudflareRedirectUri()
    const url = await startAuthorization(
      { id: client.client_id },
      options.store ?? redisAuthorizationStore,
      { userId: user.id, sessionId: user.session_id, orgId: c.get("org_id") },
      features,
      fetchFn
    )
    log.info(
      { orgId: c.get("org_id"), redirectUri, features },
      "cloudflare oauth start"
    )
    return c.json({ url })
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
        result,
        fetchFn
      )
      await audit(c, "cloudflare.connected", { method: "token" })
    }
    return c.json(result)
  })

  const remove =
    (target: "oauth" | "token" | "all") =>
    async (c: Context<CloudflareEnv>) => {
      const { revoked } = await removeCredentials(
        db,
        c.get("org_id"),
        target,
        fetchFn
      )
      await audit(c, "cloudflare.disconnected", { target, revoked })
      return c.json({ ok: true, ...(revoked ? {} : { warning: "CF_REVOKE" }) })
    }
  router.delete(base + "/connection", remove("all"))
  router.delete(base + "/connection/oauth", remove("oauth"))
  router.delete(base + "/connection/token", remove("token"))

  router.get(base + "/zones", async (c) => {
    const org = c.get("org_id")
    const { client, connection } = await workspaceClient(db, org, fetchFn)
    return c.json({
      zones: await listConnectionZones(org, connection, client, {
        fetchFn,
        refresh: c.req.query("refresh") === "1",
      }),
    })
  })

  router.get(base + "/r2/buckets", async (c) => {
    const { accountId, jurisdiction } = cloudflareInput(
      z.object({
        accountId: CloudflareIdSchema,
        jurisdiction: z.enum(R2_JURISDICTIONS),
      }),
      c.req.query()
    )
    const { client } = await accountClient(
      db,
      c.get("org_id"),
      accountId,
      fetchFn
    )
    return c.json({
      buckets: await listR2Buckets(client, accountId, jurisdiction),
    })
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
