// SPDX-License-Identifier: AGPL-3.0-only
import type { CaddyHandler, CaddyRoute } from "./types.js"

export interface CdnAppConfig {
  cdn_mode: "off" | "internal" | "external"
  cdn_cache_ttl_s: number | null
  cdn_cache_paths: string[] | null
  cdn_compression: boolean | null
  cdn_image_optim: boolean | null
  cdn_headers: string | null
  cdn_external_provider: string | null
}

export interface ApplyCdnOptions {
  staticRoot?: string
}

function parseHeaders(value: string | null): Record<string, string> | null {
  if (!value) return null
  try {
    const parsed = JSON.parse(value) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null
    }
    const headers: Record<string, string> = {}
    for (const [name, headerValue] of Object.entries(parsed)) {
      if (typeof headerValue === "string") headers[name] = headerValue
    }
    return Object.keys(headers).length > 0 ? headers : null
  } catch {
    return null
  }
}

function buildHeadersHandler(headers: Record<string, string>): CaddyHandler {
  const set: Record<string, string[]> = {}
  for (const [name, value] of Object.entries(headers)) {
    set[name] = [value]
  }
  // Deferred: replaces the header the app sends instead of adding a second one.
  return { handler: "headers", response: { deferred: true, set } }
}

// Files that are the same for every visitor, signed in or not.
const STATIC_FILE =
  "(?i)\\.(css|js|mjs|map|json|wasm|png|jpe?g|gif|webp|avif|svg|ico|bmp|woff2?|ttf|otf|eot|mp3|mp4|webm|ogg|pdf|txt|xml|webmanifest)$"

/**
 * Caches the listed paths only. The cache key has no cookie in it, so a page
 * asked for with a cookie may belong to one visitor: only static files are
 * cached for those requests, and no answer that sets a cookie is ever stored.
 */
function buildCacheHandler(paths: string[], ttl: number): CaddyHandler {
  return {
    handler: "subroute",
    routes: [
      {
        match: [
          { path: paths, header: { Cookie: null } },
          { path: paths, path_regexp: { pattern: STATIC_FILE } },
        ],
        handle: [
          {
            handler: "cache",
            // The module silently ignores a ttl set beside "handler".
            Configuration: { DefaultCache: { ttl: `${ttl}s` } },
          },
          // After the cache, so that it sees the header and does not store.
          {
            handler: "headers",
            response: {
              require: { headers: { "Set-Cookie": ["*"] } },
              set: { "Cache-Control": ["private, no-store"] },
            },
          },
        ],
      },
    ],
  }
}

function buildImageFilterHandler(root: string): CaddyHandler {
  return {
    handler: "subroute",
    routes: [
      {
        match: [
          {
            path: ["*.jpg", "*.jpeg", "*.png", "*.gif", "*.webp"],
            query: { w: ["*"] },
          },
        ],
        handle: [
          {
            handler: "image_filter",
            root,
            filter_order: ["0000_resize"],
            filters: {
              "0000_resize": {
                width: "{query.w}",
                height: "0",
              },
            },
            max_concurrent: 2,
          },
        ],
      },
    ],
  }
}

export function applyCdnHandlers(
  config: CdnAppConfig,
  route: CaddyRoute,
  opts: ApplyCdnOptions = {}
): CaddyRoute {
  if (config.cdn_mode === "off") return route

  const existing = [...(route.handle ?? [])]
  const reverseProxyIndex = existing.findIndex(
    (handler) =>
      typeof handler === "object" &&
      handler !== null &&
      (handler as { handler?: unknown }).handler === "reverse_proxy"
  )
  const insertAt = reverseProxyIndex === -1 ? 0 : reverseProxyIndex
  const injected: CaddyHandler[] = []

  if (config.cdn_mode === "internal") {
    if (config.cdn_image_optim && opts.staticRoot) {
      injected.push(buildImageFilterHandler(opts.staticRoot))
    }

    if (config.cdn_compression) {
      injected.push({
        handler: "encode",
        encodings: { br: {}, zstd: {}, gzip: {} },
      })
    }

    const paths = config.cdn_cache_paths ?? []
    const ttl = config.cdn_cache_ttl_s ?? 0
    if (ttl > 0 && paths.length > 0) {
      injected.push(buildCacheHandler(paths, ttl))
    }
  }

  const headers = parseHeaders(config.cdn_headers)
  if (headers) {
    injected.push(buildHeadersHandler(headers))
  }

  if (injected.length === 0) return route

  return {
    ...route,
    handle: [
      ...existing.slice(0, insertAt),
      ...injected,
      ...existing.slice(insertAt),
    ],
  }
}
