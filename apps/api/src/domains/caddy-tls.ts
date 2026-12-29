// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq, or } from "drizzle-orm"
import { apps, secrets } from "@ploydok/db"
import {
  getCloudflareToken,
  getOrgCloudflareConnection,
} from "../cloudflare/connection"
import type { Db } from "@ploydok/db"
import type { CaddyTlsOptions } from "../caddy/types"
import { decryptSecret } from "../secrets/crypto"

export const CLOUDFLARE_API_TOKEN_KEY = "CLOUDFLARE_API_TOKEN"

export type Dns01Provider =
  | "cloudflare"
  | "route53"
  | "ovh"
  | "digitalocean"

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
  return connection ? { api_token: await getCloudflareToken(connection) } : null
}

export async function getCaddyTlsOptionsForDomain(
  db: Db,
  appId: string,
  tlsMode: "http01" | "dns01",
  dns01Provider: Dns01Provider | string | null | undefined,
): Promise<CaddyTlsOptions | null> {
  if (tlsMode === "http01") {
    return { mode: "http01" }
  }

  if (dns01Provider !== "cloudflare") {
    return null
  }

  const providerConfig = await getCloudflareDns01Config(db, appId)
  if (!providerConfig)
    throw new Error(
      "Cloudflare DNS-01 requires a workspace connection or CLOUDFLARE_API_TOKEN"
    )

  return {
    mode: "dns01",
    provider: "cloudflare",
    providerConfig,
  }
}
