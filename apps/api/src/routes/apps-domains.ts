// SPDX-License-Identifier: AGPL-3.0-only
import { Hono } from "hono"
import { z } from "zod"
import { randomBytes } from "node:crypto"
import { and, eq } from "drizzle-orm"
import { nanoid } from "nanoid"
import { createDb, tls_certificates, domains } from "@ploydok/db"
import type { Db } from "@ploydok/db"
import { env } from "../env"
import { getAppForOwner, getAppForUser } from "@ploydok/db/queries"
import {
  listDomainsForApp,
  addDomain,
  deleteDomain,
  getDomain,
  updateDomainTlsStatus,
  updateDomainDns01,
  getDomainByHostname,
} from "@ploydok/db/queries"
import { CaddyClient } from "../caddy/client"
import { domainVerifyQueue } from "../worker/queues"
import { childLogger } from "../logger"
import type { AuthUser } from "../auth/middleware"
import { requireSecondFactor } from "../auth/middleware"
import { requireScope } from "../auth/require-scope"
import { encryptField, decryptField } from "../github/app-credentials"
import { listDomainAccess } from "../domains/access"
import { resolveCertificateValidation } from "../domains/caddy-tls"
import {
  CloudflareError,
  cloudflareFailure,
  type CloudflareFetch,
} from "../cloudflare/client"
import {
  getOrgCloudflareConnection,
  workspaceClient,
} from "../cloudflare/connection"
import {
  hasPublicAddress,
  removeDomainRecords,
  type DomainDnsResult,
} from "../cloudflare/domain-records"
import { hostnameCdn, removeHostnameCdn } from "../cloudflare/hostname-cdn"
import { tunnelPublisher } from "../cloudflare/publications"
import { productionTunnelRuntime } from "../cloudflare/runtime"
import { parseAndValidateCert } from "../domains/cert-parser"
import {
  assertDomainAvailable,
  DomainCollisionError,
  InvalidAppDomainError,
  isUniqueDomainConstraintError,
  lockDomain,
} from "../domains/availability"

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * Hostname validation regex.
 * - Starts with a letter or digit.
 * - Allows letters, digits, hyphens, and dots.
 * - TLD must be at least 2 letters.
 * - Total length ≤ 253 characters (DNS limit).
 *
 * Note: we allow subdomains (e.g. api.example.com) and international-looking
 * hostnames at the surface level — DNS constraints are enforced at the DNS
 * layer, not here. Pure IP addresses are rejected intentionally.
 */
const DNS_LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
const HOSTNAME_REGEX = new RegExp(`^(?:${DNS_LABEL}\\.)+[a-z]{2,63}$`, "i")
const WILDCARD_HOSTNAME_REGEX = new RegExp(
  `^\\*\\.(?:${DNS_LABEL}\\.)+[a-z]{2,63}$`,
  "i"
)

const log = childLogger("domains")

// ---------------------------------------------------------------------------
// Validation schemas
// ---------------------------------------------------------------------------

// Only providers whose credentials getCaddyTlsOptionsForDomain can supply.
const Dns01ProviderEnum = z.enum(["cloudflare"])

// "auto" is resolved on write: the stored mode is always http01 or dns01.
const TlsModeEnum = z.enum(["auto", "http01", "dns01"])

const AddDomainBody = z.object({
  hostname: z
    .string()
    .min(4, "Hostname too short")
    .max(255, "Hostname too long"),
  tls_mode: TlsModeEnum.optional().default("http01"),
  dns01_provider: Dns01ProviderEnum.optional(),
  wildcard: z.boolean().optional().default(false),
  /** Also create the DNS records when Cloudflare manages the domain. */
  create_dns: z.boolean().optional().default(false),
  /** Confirms that a CDN set on this hostname is removed first. */
  remove_cdn: z.boolean().optional().default(false),
})
const RecheckBody = AddDomainBody.pick({ create_dns: true })

const SwitchTlsModeBody = z.object({
  tls_mode: TlsModeEnum,
  dns01_provider: Dns01ProviderEnum.optional(),
})

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function getUser(c: { get: (key: string) => unknown }): AuthUser {
  return c.get("user") as AuthUser
}

function serializeDomain(row: {
  id: string
  hostname: string
  tls_status: string
  tls_mode?: string | null
  dns01_provider?: string | null
  verify_token?: string | null
  verify_error?: string | null
  created_at: Date | null
}) {
  return {
    id: row.id,
    hostname: row.hostname,
    tlsStatus: row.tls_status,
    tlsMode: row.tls_mode ?? "http01",
    dns01Provider: row.dns01_provider ?? null,
    // expose verify_token so user can set the TXT record
    verifyToken: row.verify_token ?? null,
    verifyError: row.verify_error ?? null,
    createdAt: row.created_at?.toISOString() ?? null,
  }
}

function normalizeDomainHostname(
  rawHostname: string,
  wildcard: boolean
):
  | { ok: true; hostname: string; isWildcard: boolean }
  | { ok: false; message: string } {
  const lower = rawHostname.trim().toLowerCase()
  const hostname = wildcard && !lower.startsWith("*.") ? `*.${lower}` : lower
  const isWildcard = hostname.startsWith("*.")

  if (hostname.length > 253) {
    return { ok: false, message: "Hostname too long" }
  }

  const valid = isWildcard
    ? WILDCARD_HOSTNAME_REGEX.test(hostname)
    : HOSTNAME_REGEX.test(hostname)

  if (!valid) {
    return {
      ok: false,
      message: isWildcard
        ? "Invalid wildcard hostname format (e.g. *.example.com)"
        : "Invalid hostname format (e.g. app.example.com)",
    }
  }

  return { ok: true, hostname, isWildcard }
}

// ---------------------------------------------------------------------------
// Caddy integration helpers
//
// Strategy: try-catch silencieux (MVP trade-off).
// The DB is the source of truth for domain ownership. Caddy registration is
// performed only after DNS ownership verification. Cleanup remains best-effort:
// if Caddy is down, deleting the DB row still succeeds.
// ---------------------------------------------------------------------------

const caddyClient = new CaddyClient(
  Bun.env["CADDY_ADMIN_URL"] ?? "http://127.0.0.1:2020"
)

/**
 * Attempt to remove a custom hostname route from Caddy. Silently logs on failure.
 */
async function tryCaddyRemoveDomain(
  domainId: string,
  hostname: string
): Promise<void> {
  try {
    await caddyClient.removeRoute(`domain-${domainId}`)
    log.info({ domainId, hostname }, "caddy: domain route removed")
  } catch (err) {
    log.warn(
      { domainId, hostname, err },
      "caddy: failed to remove domain route — DB record deleted anyway"
    )
  }
}

// ---------------------------------------------------------------------------
// Router factory
// ---------------------------------------------------------------------------

export function createAppsDomainsRouter(
  db: Db,
  cloudflareFetch?: CloudflareFetch
): Hono {
  const router = new Hono()

  async function resolveTls(
    appId: string,
    hostname: string,
    body: z.infer<typeof SwitchTlsModeBody>
  ) {
    if (body.tls_mode !== "auto")
      return {
        tls_mode: body.tls_mode,
        dns01_provider: body.dns01_provider ?? null,
      }
    return resolveCertificateValidation(db, appId, hostname, cloudflareFetch)
  }

  // Writing to the workspace's Cloudflare account takes the same rights as the
  // Cloudflare page: an owner, and the management scope for an API token.
  async function canWriteCloudflare(user: AuthUser, appId: string) {
    return (
      (!user.token_scopes || user.token_scopes.includes("admin:*")) &&
      !!(await getAppForOwner(db, appId, user.id))
    )
  }

  async function createDns(
    user: AuthUser,
    app: { id: string; project_id: string },
    domain: { id: string; hostname: string; verify_token: string | null }
  ): Promise<DomainDnsResult> {
    if (!(await canWriteCloudflare(user, app.id))) return "skipped"
    return tunnelPublisher(
      db,
      productionTunnelRuntime(db),
      cloudflareFetch
    ).serveDirectly(app.project_id, app.id, domain)
  }

  /** The error to answer with, or null once no CDN uses the hostname. */
  async function removeCdn(
    user: AuthUser,
    app: { id: string; project_id: string },
    hostname: string,
    confirmed: boolean
  ) {
    try {
      const sites = (
        await hostnameCdn(db, app.project_id, hostname, confirmed)
      ).filter((site) => site.app_id === app.id && site.status !== "disabled")
      if (!sites.length) return null
      if (!(await canWriteCloudflare(user, app.id)))
        throw new CloudflareError("CF_PERMISSION", 403)
      const { client } = await workspaceClient(
        db,
        app.project_id,
        cloudflareFetch
      )
      await removeHostnameCdn(db, client, sites)
      return null
    } catch (error) {
      if (!(error instanceof CloudflareError)) throw error
      return {
        status: error.status,
        body: { error: { code: error.code, message: error.code } },
      }
    }
  }

  // Best effort, like the Caddy cleanup: the domain is already gone here.
  async function tryRemoveRecords(
    orgId: string,
    domain: { id: string; hostname: string }
  ): Promise<void> {
    try {
      if (!(await getOrgCloudflareConnection(db, orgId))) return
      const { client } = await workspaceClient(db, orgId, cloudflareFetch)
      await removeDomainRecords(client, domain)
    } catch (err) {
      log.warn(
        { domainId: domain.id, reason: cloudflareFailure(err) },
        "cloudflare: domain records could not be removed"
      )
    }
  }

  const wildcardZoneError = {
    error: {
      code: "WILDCARD_ZONE_REQUIRED",
      message:
        "Wildcard domains need an active Cloudflare zone connected to this workspace and a Cloudflare API token saved in the Cloudflare page, Connection tab. An OAuth connection alone is not enough",
    },
  }

  const sf = requireSecondFactor(db)

  // -------------------------------------------------------------------------
  // GET /:id/domains — List custom domains for an app
  // -------------------------------------------------------------------------

  router.get("/:id/domains", requireScope("apps:read"), async (c) => {
    const user = getUser(c)
    const appId = c.req.param("id")

    const app = await getAppForUser(db, appId, user.id)
    if (!app) {
      return c.json(
        { error: { code: "NOT_FOUND", message: "App not found" } },
        404
      )
    }

    const rows = await listDomainsForApp(db, appId)

    return c.json({ domains: rows.map(serializeDomain) })
  })

  // -------------------------------------------------------------------------
  // GET /:id/domains/access: How visitors reach each hostname (live DNS)
  // -------------------------------------------------------------------------

  router.get("/:id/domains/access", requireScope("apps:read"), async (c) => {
    const user = getUser(c)
    const appId = c.req.param("id")

    const app = await getAppForUser(db, appId, user.id)
    if (!app) {
      return c.json(
        { error: { code: "NOT_FOUND", message: "App not found" } },
        404
      )
    }

    const rows = await listDomainsForApp(db, appId)
    const hostnames = rows.map((row) => row.hostname)
    if (app.domain) hostnames.push(app.domain)

    return c.json({
      access: await listDomainAccess(db, appId, hostnames),
      directAccess: hasPublicAddress(),
    })
  })

  // -------------------------------------------------------------------------
  // POST /:id/domains — Add a custom domain
  // -------------------------------------------------------------------------

  router.post("/:id/domains", requireScope("apps:write"), sf, async (c) => {
    const user = getUser(c)
    const appId = c.req.param("id")!

    const app = await getAppForUser(db, appId, user.id)
    if (!app) {
      return c.json(
        { error: { code: "NOT_FOUND", message: "App not found" } },
        404
      )
    }

    let body: z.infer<typeof AddDomainBody>
    try {
      body = AddDomainBody.parse(await c.req.json())
    } catch (err) {
      return c.json(
        { error: { code: "VALIDATION_ERROR", message: String(err) } },
        400
      )
    }

    const normalized = normalizeDomainHostname(body.hostname, body.wildcard)
    if (!normalized.ok) {
      return c.json(
        {
          error: {
            code: "VALIDATION_ERROR",
            message: normalized.message,
          },
        },
        400
      )
    }

    if (normalized.isWildcard && body.tls_mode === "http01") {
      return c.json(
        {
          error: {
            code: "VALIDATION_ERROR",
            message: "Wildcard domains require tls_mode=dns01",
          },
        },
        400
      )
    }

    if (body.tls_mode === "dns01" && !body.dns01_provider) {
      return c.json(
        {
          error: {
            code: "VALIDATION_ERROR",
            message: "dns01_provider is required when tls_mode=dns01",
          },
        },
        400
      )
    }

    const hostname = normalized.hostname
    const tls = await resolveTls(appId, hostname, body)
    if (!tls) return c.json(wildcardZoneError, 400)

    // A CDN here points to the tunnel that the hostname is leaving.
    const refusal = await removeCdn(user, app, hostname, body.remove_cdn)
    if (refusal) return c.json(refusal.body, refusal.status)

    const verifyToken = randomBytes(16).toString("hex")
    let row: Awaited<ReturnType<typeof addDomain>>
    try {
      row = await db.transaction(async (tx) => {
        const txDb = tx as unknown as Db
        await lockDomain(txDb, hostname)
        await assertDomainAvailable(txDb, hostname)
        return addDomain(txDb, appId, hostname, {
          ...tls,
          verify_token: verifyToken,
          requested_by_user_id: user.id,
          verify_source: "api",
        })
      })
    } catch (err) {
      if (err instanceof InvalidAppDomainError) {
        return c.json(
          { error: { code: "VALIDATION_ERROR", message: err.message } },
          400
        )
      }
      if (err instanceof DomainCollisionError || isUniqueDomainConstraintError(err)) {
        return c.json(
          { error: { code: "CONFLICT", message: "Hostname already in use" } },
          409
        )
      }
      throw err
    }

    const dns = body.create_dns ? await createDns(user, app, row) : undefined

    // Enqueue DNS verification job
    await domainVerifyQueue.add(
      "domain.verify",
      { domainId: row.id },
      { jobId: `verify-${row.id}-0` }
    )

    return c.json({ domain: serializeDomain(row), ...(dns && { dns }) }, 201)
  })

  // -------------------------------------------------------------------------
  // DELETE /:id/domains/:domainId — Remove a custom domain
  // -------------------------------------------------------------------------

  router.delete("/:id/domains/:domainId", requireScope("apps:write"), sf, async (c) => {
    const user = getUser(c)
    const appId = c.req.param("id")!
    const domainId = c.req.param("domainId")!

    const app = await getAppForUser(db, appId, user.id)
    if (!app) {
      return c.json(
        { error: { code: "NOT_FOUND", message: "App not found" } },
        404
      )
    }

    const domain = await getDomain(db, domainId)
    if (!domain || domain.app_id !== appId) {
      return c.json(
        { error: { code: "NOT_FOUND", message: "Domain not found" } },
        404
      )
    }

    const refusal = await removeCdn(
      user,
      app,
      domain.hostname,
      c.req.query("remove_cdn") === "true"
    )
    if (refusal) return c.json(refusal.body, refusal.status)

    await deleteDomain(db, domainId)
    void tryRemoveRecords(app.project_id, domain)

    // Best-effort Caddy cleanup.
    void tryCaddyRemoveDomain(domainId, domain.hostname)

    return new Response(null, { status: 204 })
  })

  // -------------------------------------------------------------------------
  // POST /:id/domains/:domainId/recheck — Re-check TLS certificate status
  // -------------------------------------------------------------------------

  router.post("/:id/domains/:domainId/recheck", requireScope("apps:write"), sf, async (c) => {
    const user = getUser(c)
    const appId = c.req.param("id")!
    const domainId = c.req.param("domainId")!

    const app = await getAppForUser(db, appId, user.id)
    if (!app) {
      return c.json(
        { error: { code: "NOT_FOUND", message: "App not found" } },
        404
      )
    }

    const domain = await getDomain(db, domainId)
    if (!domain || domain.app_id !== appId) {
      return c.json(
        { error: { code: "NOT_FOUND", message: "Domain not found" } },
        404
      )
    }

    await db
      .update(domains)
      .set({
        tls_status: "pending",
        requested_by_user_id: user.id,
        verify_source: "api",
        verify_claimed_at: null,
        verify_error: null,
        updated_at: new Date(),
      })
      .where(eq(domains.id, domainId))
    const updated = await getDomain(db, domainId)
    const body = RecheckBody.safeParse(await c.req.json().catch(() => ({})))
    const dns =
      body.success && body.data.create_dns
        ? await createDns(user, app, domain)
        : undefined

    await domainVerifyQueue.add(
      "domain.verify",
      { domainId },
      { jobId: `verify-${domainId}-recheck-${Date.now()}` }
    )

    return c.json({
      domain: serializeDomain(updated ?? domain),
      ...(dns && { dns }),
    })
  })

  // -------------------------------------------------------------------------
  // POST /:id/domains/:domainId/tls/mode — Switch TLS provisioning mode
  // -------------------------------------------------------------------------

  router.post("/:id/domains/:domainId/tls/mode", requireScope("apps:write"), sf, async (c) => {
    const user = getUser(c)
    const appId = c.req.param("id")!
    const domainId = c.req.param("domainId")!

    const app = await getAppForUser(db, appId, user.id)
    if (!app) {
      return c.json(
        { error: { code: "NOT_FOUND", message: "App not found" } },
        404
      )
    }

    const domain = await getDomain(db, domainId)
    if (!domain || domain.app_id !== appId) {
      return c.json(
        { error: { code: "NOT_FOUND", message: "Domain not found" } },
        404
      )
    }

    let body: z.infer<typeof SwitchTlsModeBody>
    try {
      body = SwitchTlsModeBody.parse(await c.req.json())
    } catch (err) {
      return c.json(
        { error: { code: "VALIDATION_ERROR", message: String(err) } },
        400
      )
    }

    if (domain.hostname.startsWith("*.") && body.tls_mode === "http01") {
      return c.json(
        {
          error: {
            code: "VALIDATION_ERROR",
            message: "Wildcard domains require tls_mode=dns01",
          },
        },
        400
      )
    }

    if (body.tls_mode === "dns01" && !body.dns01_provider) {
      return c.json(
        {
          error: {
            code: "VALIDATION_ERROR",
            message: `no dns01 credentials for ${body.dns01_provider ?? "unknown"} — dns01_provider required`,
          },
        },
        400
      )
    }

    const tls = await resolveTls(appId, domain.hostname, body)
    if (!tls) return c.json(wildcardZoneError, 400)

    const updated = await updateDomainDns01(db, domainId, tls)
    let domainForResponse = updated ?? domain

    // Re-enqueue verification on mode switch
    if (updated) {
      // Reset the gate for re-verification
      await db
        .update(domains)
        .set({
          requested_by_user_id: user.id,
          verify_source: "api",
          verify_claimed_at: null,
          verify_error: null,
        })
        .where(eq(domains.id, domainId))
      domainForResponse = (await getDomain(db, domainId)) ?? updated

      await domainVerifyQueue.add(
        "domain.verify",
        { domainId },
        { jobId: `verify-${domainId}-switch-${Date.now()}` }
      )
    }

    return c.json({ domain: serializeDomain(domainForResponse) })
  })

  // -------------------------------------------------------------------------
  // POST /:id/domains/:domain/tls/upload — upload manual TLS cert
  // -------------------------------------------------------------------------

  const UploadCertBody = z.object({
    cert: z.string().min(10, "cert is required"),
    key: z.string().min(10, "key is required"),
  })

  router.post("/:id/domains/:domainHostname/tls/upload", requireScope("apps:write"), sf, async (c) => {
    const user = getUser(c)
    const appId = c.req.param("id")!
    const domainHostname = c.req.param("domainHostname")!

    const app = await getAppForUser(db, appId, user.id)
    if (!app) {
      return c.json(
        { error: { code: "NOT_FOUND", message: "App not found" } },
        404
      )
    }

    const domain = await getDomainByHostname(db, domainHostname.toLowerCase())
    if (!domain || domain.app_id !== appId) {
      return c.json(
        { error: { code: "NOT_FOUND", message: "Domain not found" } },
        404
      )
    }

    let body: z.infer<typeof UploadCertBody>
    try {
      body = UploadCertBody.parse(await c.req.json())
    } catch (err) {
      return c.json(
        { error: { code: "VALIDATION_ERROR", message: String(err) } },
        400
      )
    }

    const parseResult = parseAndValidateCert(
      body.cert,
      body.key,
      domainHostname
    )
    if (!parseResult.ok) {
      return c.json(
        {
          error: {
            code: "INVALID_CERT",
            message: parseResult.error ?? "Invalid certificate",
          },
        },
        400
      )
    }

    // Encrypt cert + key
    const { enc: certEnc, nonce: certNonce } = await encryptField(body.cert)
    const { enc: keyEnc, nonce: keyNonce } = await encryptField(body.key)

    // Upsert tls_certificates row
    await db
      .insert(tls_certificates)
      .values({
        id: nanoid(),
        app_id: appId,
        domain: domainHostname.toLowerCase(),
        cert_enc: certEnc,
        cert_nonce: certNonce,
        key_enc: keyEnc,
        key_nonce: keyNonce,
        not_before: parseResult.notBefore ?? null,
        not_after: parseResult.notAfter ?? null,
      })
      .onConflictDoUpdate({
        target: [tls_certificates.app_id, tls_certificates.domain],
        set: {
          cert_enc: certEnc,
          cert_nonce: certNonce,
          key_enc: keyEnc,
          key_nonce: keyNonce,
          not_before: parseResult.notBefore ?? null,
          not_after: parseResult.notAfter ?? null,
          last_alert_sent_at: null,
          created_at: new Date(),
        },
      })

    // Mark domain TLS status as issued (manual cert takes priority over ACME)
    await updateDomainTlsStatus(db, domain.id, "issued")

    log.info({ appId, domain: domainHostname }, "manual TLS cert uploaded")

    return c.json({
      uploaded: true,
      notBefore: parseResult.notBefore?.toISOString() ?? null,
      notAfter: parseResult.notAfter?.toISOString() ?? null,
      sans: parseResult.sans ?? [],
    })
  })

  // -------------------------------------------------------------------------
  // DELETE /:id/domains/:domain/tls/custom — remove manual cert, revert to ACME
  // -------------------------------------------------------------------------

  router.delete("/:id/domains/:domainHostname/tls/custom", requireScope("apps:write"), sf, async (c) => {
    const user = getUser(c)
    const appId = c.req.param("id")!
    const domainHostname = c.req.param("domainHostname")!

    const app = await getAppForUser(db, appId, user.id)
    if (!app) {
      return c.json(
        { error: { code: "NOT_FOUND", message: "App not found" } },
        404
      )
    }

    const domain = await getDomainByHostname(db, domainHostname.toLowerCase())
    if (!domain || domain.app_id !== appId) {
      return c.json(
        { error: { code: "NOT_FOUND", message: "Domain not found" } },
        404
      )
    }

    await db
      .delete(tls_certificates)
      .where(
        and(
          eq(tls_certificates.app_id, appId),
          eq(tls_certificates.domain, domainHostname.toLowerCase())
        )
      )

    // Reset TLS status to pending so ACME can retry
    await updateDomainTlsStatus(db, domain.id, "pending")

    // Reset the gate for re-verification
    await db
      .update(domains)
      .set({
        requested_by_user_id: user.id,
        verify_source: "api",
        verify_claimed_at: null,
      })
      .where(eq(domains.id, domain.id))

    // Re-enqueue DNS verification to trigger ACME re-issuance
    await domainVerifyQueue.add(
      "domain.verify",
      { domainId: domain.id },
      { jobId: `verify-${domain.id}-revert-${Date.now()}` }
    )

    log.info(
      { appId, domain: domainHostname },
      "manual TLS cert removed — reverted to ACME"
    )

    return new Response(null, { status: 204 })
  })

  return router
}

// ---------------------------------------------------------------------------
// Prod singleton
// ---------------------------------------------------------------------------

const prodDb = createDb(env.DATABASE_URL)
export const appsDomainsRouter = createAppsDomainsRouter(prodDb)
