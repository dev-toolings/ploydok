// SPDX-License-Identifier: AGPL-3.0-only
import { z } from "zod"
import {
  CloudflareHostnameSchema,
  CloudflareIdSchema,
  CloudflareOriginSchema,
  CloudflareTokenSchema,
} from "./cloudflare"

const HeaderNameSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z][A-Za-z0-9-]*$/, "invalid HTTP header name")

const CachePathSchema = z
  .string()
  .min(1)
  .max(256)
  .regex(/^\//, "cache paths must start with /")

export const CdnModeSchema = z.enum(["off", "internal", "external"])
export type CdnMode = z.infer<typeof CdnModeSchema>

export const CdnExternalProviderSchema = z.literal("cloudflare")
export type CdnExternalProvider = z.infer<typeof CdnExternalProviderSchema>

export const CdnConfigSchema = z.object({
  mode: CdnModeSchema.default("off"),
  cache_ttl_s: z.number().int().min(0).max(86_400).default(300),
  cache_paths: z.array(CachePathSchema).max(32).default([]),
  compression: z.boolean().default(false),
  image_optim: z.boolean().default(false),
  headers: z.record(HeaderNameSchema, z.string().max(1024)).default({}),
  external_provider: CdnExternalProviderSchema.nullable().default(null),
})
export type CdnConfig = z.infer<typeof CdnConfigSchema>

export const CloudflareManagedCdnSchema = z
  .object({
    api_token: CloudflareTokenSchema.optional(),
    zone_id: CloudflareIdSchema,
    zone_name: z.string().min(1).max(255).nullable().optional(),
    hostname: CloudflareHostnameSchema,
    /** Not needed for a hostname published through a tunnel. */
    origin: CloudflareOriginSchema.optional(),
    cache_ttl_s: z.number().int().min(0).max(86_400).default(7200),
    cache_paths: z.array(CachePathSchema).max(32).default(["/assets/*"]),
    cache_all: z.boolean().optional(),
    headers: z.record(HeaderNameSchema, z.string().max(1024)).default({}),
  })
  .refine((row) => row.origin?.toLowerCase() !== row.hostname, {
    message: "The origin must differ from the proxied host",
    path: ["origin"],
  })
  .refine(
    (row) =>
      !row.cache_ttl_s ||
      row.cache_all ||
      (row.cache_paths.length > 0 && !row.cache_paths.includes("/*")),
    {
      message: "Confirm caching the entire hostname",
      path: ["cache_paths"],
    }
  )
export type CloudflareManagedCdn = z.infer<typeof CloudflareManagedCdnSchema>

/** No paths: everything cached for the hostname. A trailing * is a prefix. */
export const CloudflarePurgeSchema = z.object({
  paths: z.array(CachePathSchema).min(1).max(30).optional(),
})
export type CloudflarePurge = z.infer<typeof CloudflarePurgeSchema>

export interface CloudflareManagedCdnStatus {
  configured: boolean
  zone_id: string | null
  zone_name: string | null
  hostname: string | null
  origin: string | null
  status: "pending" | "syncing" | "configured" | "failed" | "disabled" | null
  sync_step: "validation" | "cache" | "dns" | "caddy" | "disable" | null
  last_purged_at: string | null
  last_purge_error: string | null
  last_sync_error: string | null
  synced_at: string | null
  dns_record_id: string | null
  ruleset_rule_id: string | null
}
