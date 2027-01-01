// SPDX-License-Identifier: AGPL-3.0-only
import { createRedis } from "@ploydok/db"
import type { Context } from "hono"
import { env } from "../env"
import { checkRateLimit } from "../webhooks/rate-limit"
import { trustedClientIp } from "./client-ip"

const redis = createRedis(env.REDIS_URL)

export const PASSWORD_LOGIN_LIMIT = 10
export const PASSWORD_LOGIN_WINDOW_SEC = 5 * 60
export const LOGIN_OPTIONS_LIMIT = 20
export const LOGIN_OPTIONS_WINDOW_SEC = 60

type RateLimitRedis = Parameters<typeof checkRateLimit>[0]

function clientKey(c: Context): string {
  return trustedClientIp(c) ?? "unknown"
}

export function passwordLoginRateLimitKey(ip: string, email: string): string {
  return `rl:auth:login:${ip}:${email}`
}

export function loginOptionsRateLimitKey(ip: string): string {
  return `rl:auth:login-options:${ip}`
}

export async function allowPasswordLoginAttempt(
  c: Context,
  email: string,
  rateLimitRedis: RateLimitRedis = redis
): Promise<boolean> {
  const result = await checkRateLimit(
    rateLimitRedis,
    passwordLoginRateLimitKey(clientKey(c), email),
    PASSWORD_LOGIN_WINDOW_SEC,
    PASSWORD_LOGIN_LIMIT
  )
  return result.allowed
}

export async function clearPasswordLoginRateLimit(
  c: Context,
  email: string,
  rateLimitRedis: RateLimitRedis = redis
): Promise<void> {
  await rateLimitRedis.del(passwordLoginRateLimitKey(clientKey(c), email))
}

export async function allowLoginOptionsAttempt(
  c: Context,
  rateLimitRedis: RateLimitRedis = redis
): Promise<boolean> {
  const result = await checkRateLimit(
    rateLimitRedis,
    loginOptionsRateLimitKey(clientKey(c)),
    LOGIN_OPTIONS_WINDOW_SEC,
    LOGIN_OPTIONS_LIMIT
  )
  return result.allowed
}
