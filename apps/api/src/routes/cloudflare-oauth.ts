// SPDX-License-Identifier: AGPL-3.0-only
import { Hono } from "hono"
import { eq } from "drizzle-orm"
import { projects, type Db } from "@ploydok/db"
import { insertAuditEntry, isOrgRuntimeManager } from "@ploydok/db/queries"
import {
  CloudflareOAuthClientSchema,
  CloudflareOAuthCompleteSchema,
  type CloudflareOAuthClient,
} from "@ploydok/shared"
import {
  requireAdminSession,
  requireInstanceAdmin,
} from "../auth/instance-admin"
import type { AuthUser } from "../auth/middleware"
import {
  CloudflareError,
  cloudflareFailure,
  type CloudflareFetch,
} from "../cloudflare/client"
import {
  cloudflareInput,
  completeAuthorization,
} from "../cloudflare/connection"
import {
  cloudflareRedirectUri,
  deleteOAuthClient,
  getOAuthClientRow,
  redisAuthorizationStore,
  saveOAuthClient,
  verifyOAuthClient,
  type AuthorizationStore,
} from "../cloudflare/oauth"
import { childLogger } from "../logger"
import { cloudflareErrorResponse } from "./cloudflare"

const log = childLogger("cloudflare.oauth")

/** Instance-wide side of Cloudflare OAuth: its client, and the user's return. */
export function createCloudflareOAuthRouter(
  db: Db,
  options: { fetchFn?: CloudflareFetch; store?: AuthorizationStore } = {}
) {
  const router = new Hono<{ Variables: { user: AuthUser } }>()
  const admin = requireInstanceAdmin(db)
  const store = options.store ?? redisAuthorizationStore
  router.use("*", requireAdminSession)
  router.onError(cloudflareErrorResponse)

  const audit = (
    userId: string,
    action: string,
    target: string,
    orgId?: string
  ) =>
    insertAuditEntry(db, {
      user_id: userId,
      action,
      target_type: orgId ? "cloudflare_connection" : "cloudflare_oauth_client",
      target_id: target,
      ...(orgId ? { org_id: orgId, metadata: { method: "oauth" } } : {}),
      created_at: new Date(),
    })

  router.get("/oauth/client", admin, async (c) => {
    const row = await getOAuthClientRow(db)
    return c.json({
      configured: !!row,
      clientId: row?.client_id ?? null,
      redirectUri: cloudflareRedirectUri(),
    } satisfies CloudflareOAuthClient)
  })

  router.put("/oauth/client", admin, async (c) => {
    const input = cloudflareInput(
      CloudflareOAuthClientSchema,
      await c.req.json().catch(() => null)
    )
    const client = { id: input.client_id, secret: input.client_secret }
    await verifyOAuthClient(client, options.fetchFn)
    const userId = c.get("user").id
    await saveOAuthClient(db, client, userId)
    await audit(userId, "cloudflare.oauth_client_saved", client.id)
    return c.json({ ok: true })
  })

  router.delete("/oauth/client", admin, async (c) => {
    await deleteOAuthClient(db)
    const userId = c.get("user").id
    await audit(userId, "cloudflare.oauth_client_removed", "instance")
    return c.json({ ok: true })
  })

  // Every outcome after a valid state names the workspace, so the page can
  // bring the owner back to it with the reason.
  router.post("/oauth/complete", async (c) => {
    const input = cloudflareInput(
      CloudflareOAuthCompleteSchema,
      await c.req.json().catch(() => null)
    )
    const user = c.get("user")
    const pending = await store.take(input.state)
    if (
      !pending ||
      pending.userId !== user.id ||
      pending.sessionId !== user.session_id ||
      !(await isOrgRuntimeManager(db, pending.orgId, user.id))
    )
      throw new CloudflareError("CF_OAUTH_STATE")
    const [org] = await db
      .select({ slug: projects.slug })
      .from(projects)
      .where(eq(projects.id, pending.orgId))
      .limit(1)
    if (!org) throw new CloudflareError("CF_OAUTH_STATE")
    let error: string | null = null
    if (!input.code) error = "CF_OAUTH_DENIED"
    else {
      try {
        await completeAuthorization(db, pending, input.code, options.fetchFn)
        await audit(
          user.id,
          "cloudflare.connected",
          pending.orgId,
          pending.orgId
        )
      } catch (cause) {
        if (!(cause instanceof CloudflareError))
          log.error(
            { errorType: cause instanceof Error ? cause.name : "unknown" },
            "Cloudflare authorization could not be saved"
          )
        error = cloudflareFailure(cause)
      }
    }
    return c.json({ orgSlug: org.slug, error })
  })

  return router
}
