// SPDX-License-Identifier: AGPL-3.0-only
import { z } from "zod"

export const CLOUDFLARED_VERSION = "2026.12.1"
export const CloudflareIdSchema = z.string().regex(/^[a-f0-9]{32}$/i)
export const CloudflareTokenSchema = z
  .string()
  .trim()
  .min(20)
  .max(512)
  .regex(/^[A-Za-z0-9_.-]+$/)
export const CloudflareHostnameSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(253)
  .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/)
export const CloudflareOriginSchema = z.union([
  z.ipv4(),
  z.ipv6(),
  CloudflareHostnameSchema,
])

export const CloudflareConnectionSchema = z
  .object({
    api_token: CloudflareTokenSchema,
    account_id: CloudflareIdSchema.optional(),
  })
  .strict()

/**
 * What a workspace can ask for, and the OAuth scopes each choice needs. Taken
 * from the permissions Cloudflare documents for the endpoints we call. A write
 * scope also reads.
 */
export const CLOUDFLARE_FEATURE_SCOPES = {
  dns: ["zone.read", "dns.write"],
  cdn: [
    "cache-settings.write",
    "account-rulesets.write",
    "account-rule-lists.write",
    "cache.purge",
  ],
  tunnels: ["argotunnel.write"],
  access: ["access.read", "access-acct.read"],
  // Cloudflare only issues a key for a permission the grant itself holds, hence
  // the bucket item scope next to the one that creates tokens.
  r2: [
    "workers-r2.write",
    "workers-r2-bucket-item.write",
    "account-api-tokens.write",
  ],
} as const
export const CloudflareFeatureSchema = z.enum([
  "dns",
  "cdn",
  "tunnels",
  "access",
  "r2",
])
export type CloudflareFeature = z.infer<typeof CloudflareFeatureSchema>

type CloudflareScope =
  (typeof CLOUDFLARE_FEATURE_SCOPES)[CloudflareFeature][number]

/**
 * Every scope the OAuth client must allow, as Cloudflare's picker shows it:
 * the row name, then the box to tick. Same order as the picker, top to bottom.
 * The picker calls the tunnel scope "Argo Tunnel (Legacy)", while Cloudflare's
 * API calls it "Cloudflare Tunnel Write".
 */
export const CLOUDFLARE_SCOPE_PICKER: Record<
  CloudflareScope,
  {
    name: string
    box: "Edit" | "Read" | "Purge"
    /** Left optional at Cloudflare: only workspaces that use R2 grant it. */
    optional?: true
  }
> = {
  "dns.write": { name: "DNS", box: "Edit" },
  "zone.read": { name: "Zone", box: "Read" },
  "account-rule-lists.write": { name: "Account Rule Lists", box: "Edit" },
  "account-rulesets.write": { name: "Account Rulesets", box: "Edit" },
  "access.read": { name: "Access: Apps and Policies", box: "Read" },
  "access-acct.read": {
    name: "Access: Organizations, Identity Providers, and Groups",
    box: "Read",
  },
  "argotunnel.write": { name: "Argo Tunnel (Legacy)", box: "Edit" },
  "cache.purge": { name: "Cache", box: "Purge" },
  "cache-settings.write": { name: "Cache Settings", box: "Edit" },
  "workers-r2.write": {
    name: "Workers R2 Storage",
    box: "Edit",
    optional: true,
  },
  "workers-r2-bucket-item.write": {
    name: "Workers R2 Storage Bucket Item",
    box: "Edit",
    optional: true,
  },
  "account-api-tokens.write": {
    name: "Account API Tokens",
    box: "Edit",
    optional: true,
  },
}

export function cloudflareGrantedFeatures(
  scopes: readonly string[]
): CloudflareFeature[] {
  return CloudflareFeatureSchema.options.filter((feature) =>
    CLOUDFLARE_FEATURE_SCOPES[feature].every((scope) => scopes.includes(scope))
  )
}

export const CloudflareOAuthStartSchema = z
  .object({ features: z.array(CloudflareFeatureSchema).max(5) })
  .strict()
export const CloudflareOAuthClientSchema = z
  .object({
    client_id: z
      .string()
      .trim()
      .min(8)
      .max(256)
      .regex(/^[\w.~-]+$/),
    client_secret: z
      .string()
      .trim()
      .min(8)
      .max(512)
      .regex(/^[\x21-\x7e]+$/),
  })
  .strict()
export const CloudflareOAuthCompleteSchema = z
  .object({
    state: z.string().min(20).max(128),
    code: z.string().min(1).max(2048).optional(),
  })
  .strict()

export interface CloudflareZone {
  id: string
  name: string
  accountId: string | null
  accountName: string | null
  plan: string | null
  status: string
}

export function cloudflareZoneForHostname(
  zones: readonly CloudflareZone[],
  hostname: string
): CloudflareZone | undefined {
  const name = hostname.toLowerCase().trim()
  return zones
    .filter((zone) => name === zone.name || name.endsWith("." + zone.name))
    .sort((a, b) => b.name.length - a.name.length)[0]
}

export function cloudflareMinimumTtl(plan?: string | null) {
  if (/business|enterprise/i.test(plan ?? "")) return 1
  if (/\bpro\b/i.test(plan ?? "")) return 3600
  return 7200
}

export const CloudflareDnsTypeSchema = z.enum([
  "A",
  "AAAA",
  "CNAME",
  "TXT",
  "MX",
])
export const CloudflareRecordSchema = z
  .object({
    type: CloudflareDnsTypeSchema,
    name: z
      .string()
      .trim()
      .toLowerCase()
      .max(253)
      .regex(
        /^(?:\*\.)?(?:[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?\.)+[a-z]{2,63}$/
      ),
    content: z.string().trim().min(1).max(4096),
    proxied: z.boolean().default(false),
    ttl: z
      .union([z.literal(1), z.number().int().min(60).max(86400)])
      .default(1),
    priority: z.number().int().min(0).max(65535).optional(),
  })
  .strict()
  .superRefine((row, ctx) => {
    const schema = {
      A: z.ipv4(),
      AAAA: z.ipv6(),
      CNAME: CloudflareHostnameSchema,
      MX: CloudflareHostnameSchema,
      TXT: z.string(),
    }[row.type]
    if (
      !schema.safeParse(row.content).success ||
      (row.type === "CNAME" && row.content.toLowerCase() === row.name)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["content"],
        message: "Invalid record target",
      })
    }
    if (
      row.proxied &&
      (row.ttl !== 1 || row.type === "TXT" || row.type === "MX")
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["proxied"],
        message: "Invalid proxy settings",
      })
    }
    if ((row.type === "MX") !== (row.priority !== undefined)) {
      ctx.addIssue({
        code: "custom",
        path: ["priority"],
        message: "Invalid mail priority",
      })
    }
  })
export type CloudflareDnsInput = z.infer<typeof CloudflareRecordSchema>
export interface CloudflareDnsRecord {
  id: string
  type: string
  name: string
  content: string
  proxied: boolean
  ttl: number
  priority?: number
  comment?: string
  modified_on: string
}

export interface CloudflareConnection {
  connected: boolean
  /** The credential API calls use. OAuth wins when both exist. */
  method: "oauth" | "token" | null
  accountId: string | null
  /** DNS-01 certificates only work with this token: Caddy keeps it for months. */
  hasApiToken: boolean
  oauth: {
    status: "active" | "expired"
    features: CloudflareFeature[]
    grantedBy: string | null
    grantedAt: string
    refreshedAt: string
  } | null
  client: { configured: boolean; canManage: boolean; redirectUri: string }
}

/** The OAuth application of the instance, for its administrators. */
export interface CloudflareOAuthClient {
  configured: boolean
  clientId: string | null
  redirectUri: string
}

/** One application of the workspace, seen from Cloudflare. */
export interface CloudflareApplication {
  id: string
  name: string
  status: string
  hostnames: string[]
  cdn: {
    hostname: string
    status: "pending" | "syncing" | "configured" | "failed" | "disabled"
    error: string | null
    lastPurgedAt: string | null
  } | null
  tunnels: { hostname: string; tunnel: string }[]
}

export const CloudflareTunnelCreateSchema = z
  .object({
    accountId: CloudflareIdSchema,
    install: z.boolean().default(false),
    name: z
      .string()
      .trim()
      .toLowerCase()
      .min(1)
      .max(63)
      .regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/),
  })
  .strict()
export const CloudflareTunnelRouteSchema = z
  .object({
    hostname: CloudflareHostnameSchema,
    zoneId: CloudflareIdSchema,
    appId: z.string().min(1).max(128),
    requireAccess: z.boolean().default(false),
    previousOrigin: z.string().min(1).max(253).optional(),
  })
  .strict()
export type CloudflareTunnelRouteInput = z.infer<
  typeof CloudflareTunnelRouteSchema
>
/** Publish an app in one step. Access keeps its current state when omitted. */
export const CloudflarePublicationSchema = z
  .object({
    hostname: CloudflareHostnameSchema,
    appId: z.string().min(1).max(128),
    requireAccess: z.boolean().optional(),
    /** Confirms that the CDN of a direct domain goes away with the move. */
    removeCdn: z.boolean().optional(),
  })
  .strict()
export type CloudflarePublicationInput = z.infer<
  typeof CloudflarePublicationSchema
>
export interface CloudflareTunnelRoute {
  hostname: string
  appId: string | null
  origin: string
  requireAccess: boolean
  dnsRecordId: string | null
  zoneId: string
  /** A CDN uses this hostname and is removed with it. */
  cdn: boolean
  status: "pending" | "configured" | "failed" | "drift"
  originStatus: "ready" | "unavailable" | "unknown"
}
export interface CloudflareTunnel {
  id: string
  name: string
  status: "healthy" | "degraded" | "down" | "inactive" | "unknown"
  replicas: number
  connections: number
  managed: boolean
  serviceId: string | null
  serviceStatus: string | null
  creating?: boolean
  deleting: boolean
  installError: string | null
  routes: CloudflareTunnelRoute[]
  remoteRouteCount: number | null
}
export interface CloudflareForeignTunnel {
  id: string
  name: string
  status: CloudflareTunnel["status"]
}
export interface CloudflareTunnelList {
  tunnels: CloudflareTunnel[]
  /** Account tunnels this workspace does not own. Display only. */
  foreign: CloudflareForeignTunnel[]
  applications: { id: string; name: string; domain: string; status: string }[]
}
