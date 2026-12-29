// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq, or } from "drizzle-orm"
import { apps, secrets } from "@ploydok/db"
import {
  getCloudflareApiToken,
  getOrgCloudflareConnection,
} from "../cloudflare/connection"
import { cloudflareZoneForHostname } from "@ploydok/shared"
import type { Db } from "@ploydok/db"
import type { CaddyTlsOptions } from "../caddy/types"
import { CloudflareClient, type CloudflareFetch } from "../cloudflare/client"
import { childLogger } from "../logger"
import { decryptSecret } from "../secrets/crypto"

export const CLOUDFLARE_API_TOKEN_KEY = "CLOUDFLARE_API_TOKEN"

const log = childLogger("domains")

export type CertificateValidation =
  | { tls_mode: "http01"; dns01_provider: null }
  | { tls_mode: "dns01"; dns01_provider: "cloudflare" }

async function getCloudflareDns01Config(db: Db, appId: string): Promise<Record<string, string> | null> {
  const [secret] = await db
    .select({ value: secrets.value_ciphertext, nonce: secrets.nonce })
    .from(secrets)
    .where(
      and(
        eq(secrets.app_id, appId),
        eq(secrets.scope, "shared"),
        or(eq(secrets.phase, "runtime"), eq(secrets.phase, "both")),
        eq(secrets.key, CLOUDFLARE_API_TOKEN_KEY)
      )
    )
    .limit(1)
  if (secret) {
    const token = await decryptSecret(
      secret.value as Buffer,
      secret.nonce as Buffer
    )
    return token ? { api_token: token } : null
  }
  const [app] = await db
    .select({ project: apps.project_id })
    .from(apps)
    .where(eq(apps.id, appId))
    .limit(1)
  const connection = app && (await getOrgCloudflareConnection(db, app.project))
  const token = connection && (await getCloudflareApiToken(connection))
  return token ? { api_token: token } : null
}

/**
 * Pick the challenge that works for this hostname. DNS-01 needs no inbound
 * request, so it also survives a Cloudflare proxy, but the token must cover the
 * zone. Returns null for a wildcard that no connected zone covers: HTTP-01
 * cannot validate it.
 */
export async function resolveCertificateValidation(
  db: Db,
  appId: string,
  hostname: string,
  fetchFn?: CloudflareFetch
): Promise<CertificateValidation | null> {
  try {
    const config = await getCloudflareDns01Config(db, appId)
    if (config?.api_token) {
      const zones = await new CloudflareClient(
        config.api_token,
        fetchFn
      ).listZones()
      // A pending zone is not delegated yet: its records are not public.
      const active = zones.filter((zone) => zone.status === "active")
      if (cloudflareZoneForHostname(active, hostname))
        return { tls_mode: "dns01", dns01_provider: "cloudflare" }
    }
  } catch (err) {
    log.warn({ appId, hostname, err }, "Cloudflare zones could not be listed")
  }
  return hostname.startsWith("*.")
    ? null
    : { tls_mode: "http01", dns01_provider: null }
}

export async function getCaddyTlsOptionsForDomain(
  db: Db,
  appId: string,
  tlsMode: "http01" | "dns01",
  dns01Provider: string | null | undefined,
): Promise<CaddyTlsOptions> {
  if (tlsMode === "http01") {
    return { mode: "http01" }
  }

  // Never fall back to HTTP-01 silently: a wildcard would wait forever.
  if (dns01Provider !== "cloudflare") {
    throw new Error(
      `DNS-01 provider ${dns01Provider ?? "none"} is not supported. Use Cloudflare or HTTP-01`
    )
  }

  const providerConfig = await getCloudflareDns01Config(db, appId)
  if (!providerConfig)
    throw new Error(
      "Cloudflare DNS-01 requires a workspace API token or CLOUDFLARE_API_TOKEN. An OAuth connection expires too soon for Caddy"
    )

  return {
    mode: "dns01",
    provider: "cloudflare",
    providerConfig,
  }
}
