// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "bun:test"
import { Hono } from "hono"
import {
  allowLoginOptionsAttempt,
  allowPasswordLoginAttempt,
  LOGIN_OPTIONS_LIMIT,
  PASSWORD_LOGIN_LIMIT,
} from "../../src/security/auth-rate-limit"
import { trustedClientIp } from "../../src/security/client-ip"

function atomicRedis() {
  const counts = new Map<string, number>()
  return {
    eval: async (
      _script: string,
      _keyCount: number,
      key: string,
      _cutoff: number,
      _now: number,
      _member: string,
      max: number
    ) => {
      const count = counts.get(key) ?? 0
      if (count >= Number(max)) return [0, 0]
      counts.set(key, count + 1)
      return [1, Number(max) - count - 1]
    },
    del: async (key: string) => {
      counts.delete(key)
      return 1
    },
  }
}

describe("trustedClientIp", () => {
  it("ignores forwarded headers unless proxy trust is on", async () => {
    const app = new Hono()
    app.get("/ip", (c) => c.json({ ip: trustedClientIp(c, false) }))
    const res = await app.request(
      "/ip",
      { headers: { "x-forwarded-for": "192.0.2.9" } },
      { remoteAddress: "203.0.113.8" }
    )
    expect(await res.json()).toEqual({ ip: "203.0.113.8" })
  })
})

describe("auth rate limits", () => {
  it("caps password login attempts per trusted IP and email", async () => {
    const redis = atomicRedis()
    const app = new Hono()
    app.post("/login", async (c) => {
      const allowed = await allowPasswordLoginAttempt(
        c,
        "user@example.test",
        redis as never
      )
      return c.json({ allowed }, allowed ? 200 : 429)
    })

    for (let i = 0; i < PASSWORD_LOGIN_LIMIT; i += 1) {
      const res = await app.request(
        "/login",
        {
          method: "POST",
          headers: { "x-forwarded-for": `192.0.2.${i}` },
        },
        { remoteAddress: "203.0.113.10" }
      )
      expect(res.status).toBe(200)
    }
    const blocked = await app.request(
      "/login",
      {
        method: "POST",
        headers: { "x-forwarded-for": "198.51.100.1" },
      },
      { remoteAddress: "203.0.113.10" }
    )
    expect(blocked.status).toBe(429)
  })

  it("caps login options probes per trusted IP", async () => {
    const redis = atomicRedis()
    const app = new Hono()
    app.get("/options", async (c) => {
      const allowed = await allowLoginOptionsAttempt(c, redis as never)
      return c.json({ allowed }, allowed ? 200 : 429)
    })

    for (let i = 0; i < LOGIN_OPTIONS_LIMIT; i += 1) {
      const res = await app.request(
        "/options",
        { headers: { "x-forwarded-for": `198.51.100.${i}` } },
        { remoteAddress: "203.0.113.11" }
      )
      expect(res.status).toBe(200)
    }
    const blocked = await app.request(
      "/options",
      { headers: { "x-forwarded-for": "192.0.2.99" } },
      { remoteAddress: "203.0.113.11" }
    )
    expect(blocked.status).toBe(429)
  })
})
