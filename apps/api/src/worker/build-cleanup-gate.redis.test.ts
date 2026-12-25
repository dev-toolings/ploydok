// SPDX-License-Identifier: AGPL-3.0-only
import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import { createRedis } from "@ploydok/db"
import { acquireGate } from "./build-cleanup-gate"

const key = `ploydok:test:build-cleanup-gate:${crypto.randomUUID()}`
const TEST_REDIS_URL = Bun.env["PLOYDOK_TEST_REDIS_URL"]
if (!TEST_REDIS_URL) {
  console.warn("[build-cleanup-gate.redis] PLOYDOK_TEST_REDIS_URL not set: skipping")
}
// Lazy: without a server the client would retry and time the hooks out.
const redis = TEST_REDIS_URL ? createRedis(TEST_REDIS_URL) : null!
beforeAll(async () => { await redis?.del(key) })
afterAll(async () => { await redis?.del(key); await redis?.quit() })

describe.skipIf(!TEST_REDIS_URL)("build/cleanup gate Redis", () => {
  it("enforces interleavings, expiry, renewal and owner fencing", async () => {
    const writer = await acquireGate(redis, "writer", "writer", { key, ttlMs: 100 })
    expect(writer).not.toBeNull()
    expect(await acquireGate(redis, "reader", "reader", { key, ttlMs: 100 })).toBeNull()
    expect(await writer!.renew()).toBe(true)
    await Bun.sleep(160)
    expect(await writer!.renew()).toBe(false)
    const reader = await acquireGate(redis, "reader", "reader", { key, ttlMs: 100 })
    expect(reader).not.toBeNull()
    expect(await acquireGate(redis, "writer", "writer-2", { key, ttlMs: 100 })).toBeNull()
    await reader!.release()
    expect(await acquireGate(redis, "writer", "writer-2", { key, ttlMs: 100 })).not.toBeNull()
  })
})
