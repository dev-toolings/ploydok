// SPDX-License-Identifier: AGPL-3.0-only
import { isIP } from "node:net"
import type { Context } from "hono"
import { env } from "../env"

export function trustedClientIp(
  c: Context,
  trustProxyHeaders = env.PLOYDOK_TRUST_PROXY_HEADERS
): string | null {
  if (trustProxyHeaders) {
    const forwarded = c.req.header("x-forwarded-for")?.split(",")[0]?.trim()
    if (forwarded && isIP(forwarded)) return forwarded
    const realIp = c.req.header("x-real-ip")?.trim()
    if (realIp && isIP(realIp)) return realIp
  }
  const socketIp = (c.env as { remoteAddress?: unknown } | undefined)
    ?.remoteAddress
  return typeof socketIp === "string" && isIP(socketIp) ? socketIp : null
}
