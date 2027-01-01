// SPDX-License-Identifier: AGPL-3.0-only
import { eq } from "drizzle-orm"
import { apps } from "@ploydok/db"
import type { Db } from "@ploydok/db"
import { decryptField } from "../github/app-credentials"
import { childLogger } from "../logger"
import { orgHasFeature } from "../billing/feature-gate"
import type { CaddyMiddlewares } from "./types"

const log = childLogger("caddy-middlewares")

// bcrypt salts every hash. A new hash on each write would look like a changed
// route, reload Caddy on every reconciliation and drop WebSockets.
const hashes = new Map<string, { secret: string; hash: string }>()

async function basicAuthHash(appId: string, secret: string, pass: string) {
  const known = hashes.get(appId)
  if (known?.secret === secret) return known.hash
  const hash = await Bun.password.hash(pass, { algorithm: "bcrypt", cost: 10 })
  hashes.set(appId, { secret, hash })
  return hash
}

/**
 * Everything an app adds in front of its upstream: protection, extra handlers
 * and CDN. Every write replaces the whole route, so every writer must pass this
 * or it silently removes the protection. It reads the current row because a
 * deployment can hold one that is minutes old. Unreadable credentials throw:
 * keeping the previous route is safer than publishing without a password.
 */
export async function appRouteMiddlewares(
  db: Db,
  appId: string
): Promise<CaddyMiddlewares> {
  const [app] = await db.select().from(apps).where(eq(apps.id, appId)).limit(1)
  if (!app) return {}
  const middlewares: CaddyMiddlewares = { cdn: app }

  if (
    app.protection_basic_auth_enabled &&
    app.protection_basic_auth_user_enc &&
    app.protection_basic_auth_user_nonce &&
    app.protection_basic_auth_pass_enc &&
    app.protection_basic_auth_pass_nonce
  ) {
    const user = await decryptField(
      app.protection_basic_auth_user_enc,
      app.protection_basic_auth_user_nonce
    )
    const pass = await decryptField(
      app.protection_basic_auth_pass_enc,
      app.protection_basic_auth_pass_nonce
    )
    const secret = Buffer.from(app.protection_basic_auth_pass_enc).toString(
      "base64"
    )
    middlewares.basicAuth = {
      user,
      pass_hash: await basicAuthHash(appId, secret, pass),
    }
  }
  if (app.protection_ip_allowlist?.length)
    middlewares.ipAllowlist = app.protection_ip_allowlist
  if (app.protection_rate_limit_rps)
    middlewares.rateLimit = { rps: app.protection_rate_limit_rps }
  // Stored handlers from a previous paid plan must not be applied after a
  // downgrade. Stripe-less instances skip the check (orgHasFeature bypass).
  if (
    app.caddy_extra_handlers &&
    (await orgHasFeature(db, app.project_id, "caddy_override"))
  ) {
    try {
      middlewares.extraHandlers = JSON.parse(app.caddy_extra_handlers)
    } catch {
      log.warn({ appId }, "caddy: failed to parse caddy_extra_handlers JSON")
    }
  }
  return middlewares
}
