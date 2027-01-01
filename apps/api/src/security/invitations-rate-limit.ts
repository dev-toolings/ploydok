// SPDX-License-Identifier: AGPL-3.0-only
import { createRedis } from "@ploydok/db"
import { env } from "../env"
import { createRateLimiter } from "../webhooks/rate-limit"
import { trustedClientIp } from "./client-ip"

const redis = createRedis(env.REDIS_URL)

export { trustedClientIp }

export function createInvitationRegisterRateLimit(
  rateLimitRedis: Parameters<typeof createRateLimiter>[0]["redis"],
  options: { trustProxyHeaders?: boolean } = {}
) {
  return createRateLimiter({
    redis: rateLimitRedis,
    windowSec: 60,
    max: 10,
    keyPrefix: "rl:invitation-register",
    keyFrom: (c) => {
      const ip = trustedClientIp(c, options.trustProxyHeaders)
      return ip ? `ip:${ip}` : { key: "ip:unknown", max: 3 }
    },
  })
}

export function createInvitationOwnerRateLimit(
  rateLimitRedis: Parameters<typeof createRateLimiter>[0]["redis"],
  options: { trustProxyHeaders?: boolean } = {}
) {
  return createRateLimiter({
    redis: rateLimitRedis,
    windowSec: 60,
    max: 20,
    keyPrefix: "rl:invitation-owner",
    keyFrom: (c) => {
      const user = c.get("user") as { id?: string } | undefined
      const ip = trustedClientIp(c, options.trustProxyHeaders) ?? "unknown"
      return `user:${user?.id ?? "unknown"}:ip:${ip}`
    },
  })
}

export const invitationRegisterRateLimit =
  createInvitationRegisterRateLimit(redis)
export const invitationOwnerRateLimit = createInvitationOwnerRateLimit(redis)
