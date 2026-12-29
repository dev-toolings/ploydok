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

export interface CloudflareZone {
  id: string
  name: string
  accountId: string | null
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
  modified_on: string
}

export interface CloudflareWorkspace {
  connected: boolean
  accountId: string | null
  updatedAt: string | null
  zones: CloudflareZone[]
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
export interface CloudflareTunnelRoute {
  hostname: string
  appId: string | null
  origin: string
  requireAccess: boolean
  dnsRecordId: string | null
  zoneId: string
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
  routes: CloudflareTunnelRoute[]
  remoteRouteCount: number | null
}
export interface CloudflareTunnelList {
  tunnels: CloudflareTunnel[]
  applications: { id: string; name: string; domain: string; status: string }[]
}
