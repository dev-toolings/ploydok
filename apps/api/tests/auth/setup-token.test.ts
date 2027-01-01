// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, test, beforeEach, afterEach, spyOn } from "bun:test"
import { Hono } from "hono"
import { env, resolveSetupTokenRequired } from "../../src/env"
import {
  __resetSetupTokenForTest,
  bootstrapSetupToken,
  clearSetupToken,
  consumeSetupToken,
  getSetupTokenState,
  getSetupTokenValue,
  setupSessionMaxAge,
  validateSetupToken,
} from "../../src/auth/setup-token"
import { createAuthRouter, setupOriginTrusted } from "../../src/routes/auth"
import type { Db } from "@ploydok/db"

function makeDb(userCount: number): Db {
  return {
    select: () => ({
      from: () => ({
        limit: async () =>
          Array.from({ length: userCount }, (_, i) => ({ id: `u${i}` })),
      }),
    }),
  } as unknown as Db
}

describe("setup-token", () => {
  const testEnv = env as { PLOYDOK_SETUP_TOKEN_REQUIRED: boolean }
  let tokenRequired = testEnv.PLOYDOK_SETUP_TOKEN_REQUIRED

  beforeEach(() => {
    tokenRequired = testEnv.PLOYDOK_SETUP_TOKEN_REQUIRED
    testEnv.PLOYDOK_SETUP_TOKEN_REQUIRED = true
    __resetSetupTokenForTest()
    delete Bun.env["PLOYDOK_SETUP_TOKEN"]
  })

  afterEach(() => {
    testEnv.PLOYDOK_SETUP_TOKEN_REQUIRED = tokenRequired
  })

  test("leaves setup open when the token lock is off", async () => {
    testEnv.PLOYDOK_SETUP_TOKEN_REQUIRED = false
    await bootstrapSetupToken(makeDb(0))
    expect(getSetupTokenState().active).toBe(false)
  })

  test("does not generate a token when users already exist", async () => {
    await bootstrapSetupToken(makeDb(1))
    expect(getSetupTokenState().active).toBe(false)
  })

  test("generates a single-use token on empty DB", async () => {
    await bootstrapSetupToken(makeDb(0))
    expect(getSetupTokenState().active).toBe(true)
  })

  test("rejects mismatched tokens", async () => {
    await bootstrapSetupToken(makeDb(0))
    expect(consumeSetupToken("wrong")).toBe(false)
    expect(consumeSetupToken(undefined)).toBe(false)
  })

  test("clearSetupToken disables further consumption", async () => {
    await bootstrapSetupToken(makeDb(0))
    clearSetupToken()
    expect(getSetupTokenState().active).toBe(false)
  })

  test("the first boot banner never prints an operator-provided setup code", async () => {
    const code = "operator-provided-test-code"
    Bun.env["PLOYDOK_SETUP_TOKEN"] = code
    const banner = spyOn(console, "warn").mockImplementation(() => {})
    try {
      await bootstrapSetupToken(makeDb(0))
      const output = banner.mock.calls.flat().join("\n")
      expect(output.includes(code)).toBe(false)
      expect(output.includes("/setup?")).toBe(false)
      expect(output).toContain(`${env.WEB_ORIGIN}/setup`)
      expect(consumeSetupToken(code)).toBe(true)
    } finally {
      banner.mockRestore()
    }
  })

  test("env override has no expiry but is consumed once", async () => {
    Bun.env["PLOYDOK_SETUP_TOKEN"] = "x".repeat(32)
    await bootstrapSetupToken(makeDb(0))
    const state = getSetupTokenState()
    expect(state.active).toBe(true)
    expect(state.expires_at).toBeNull()
    expect(validateSetupToken("x".repeat(32))).toBe(true)
    expect(validateSetupToken("x".repeat(32))).toBe(true)
    expect(consumeSetupToken("x".repeat(32))).toBe(true)
    expect(consumeSetupToken("x".repeat(32))).toBe(false)
    expect(getSetupTokenState().active).toBe(false)
  })

  test("reports where the live token came from", async () => {
    await bootstrapSetupToken(makeDb(0))
    expect(getSetupTokenState().source).toBe("generated")

    __resetSetupTokenForTest()
    Bun.env["PLOYDOK_SETUP_TOKEN"] = "y".repeat(32)
    await bootstrapSetupToken(makeDb(0))
    expect(getSetupTokenState().source).toBe("env")

    clearSetupToken()
    expect(getSetupTokenState().source).toBeNull()
  })

  // Une valeur trop courte est ignorée sans erreur : l'API sert alors un token
  // aléatoire, et une URL construite depuis .env.local partirait en 403.
  test("falls back to a generated token when the env value is too short", async () => {
    Bun.env["PLOYDOK_SETUP_TOKEN"] = "tooshort"
    await bootstrapSetupToken(makeDb(0))
    const state = getSetupTokenState()
    expect(state.source).toBe("generated")
    expect(validateSetupToken("tooshort")).toBe(false)
  })

  test("caps the setup cookie lifetime even for a permanent token", async () => {
    Bun.env["PLOYDOK_SETUP_TOKEN"] = "z".repeat(32)
    await bootstrapSetupToken(makeDb(0))
    expect(getSetupTokenState().expires_at).toBeNull()
    expect(setupSessionMaxAge()).toBe(30 * 60)
  })

  test("exposes no cookie value once the token is gone", async () => {
    await bootstrapSetupToken(makeDb(0))
    expect(getSetupTokenValue()).toBeString()
    clearSetupToken()
    expect(getSetupTokenValue()).toBeNull()
    expect(setupSessionMaxAge()).toBe(0)
  })

  test("bootstrap is idempotent", async () => {
    await bootstrapSetupToken(makeDb(0))
    const first = getSetupTokenState()
    await bootstrapSetupToken(makeDb(0))
    const second = getSetupTokenState()
    expect(first.expires_at).toBe(second.expires_at)
  })
})

describe("setup token default", () => {
  test("requires the token in production unless the operator turns it off", () => {
    expect(resolveSetupTokenRequired("prod", undefined)).toBe(true)
    expect(resolveSetupTokenRequired("prod", false)).toBe(false)
    expect(resolveSetupTokenRequired("prod", true)).toBe(true)
  })

  test("keeps setup open in explicit non-prod environments", () => {
    expect(resolveSetupTokenRequired("dev", undefined)).toBe(false)
    expect(resolveSetupTokenRequired("test", undefined)).toBe(false)
    expect(resolveSetupTokenRequired("dev", true)).toBe(true)
  })
})

describe("setup origin lock", () => {
  const mutableEnv = env as {
    NODE_ENV: "dev" | "prod" | "test"
    PLOYDOK_SETUP_TOKEN_REQUIRED: boolean
  }
  let nodeEnv = mutableEnv.NODE_ENV
  let tokenRequired = mutableEnv.PLOYDOK_SETUP_TOKEN_REQUIRED

  beforeEach(() => {
    nodeEnv = mutableEnv.NODE_ENV
    tokenRequired = mutableEnv.PLOYDOK_SETUP_TOKEN_REQUIRED
    mutableEnv.PLOYDOK_SETUP_TOKEN_REQUIRED = true
    __resetSetupTokenForTest()
  })

  afterEach(() => {
    mutableEnv.NODE_ENV = nodeEnv
    mutableEnv.PLOYDOK_SETUP_TOKEN_REQUIRED = tokenRequired
  })

  test("rejects a missing or untrusted Origin in production", () => {
    mutableEnv.NODE_ENV = "prod"
    expect(
      setupOriginTrusted(new Request("http://ploydok.test/auth/setup/password"))
    ).toBe(false)
    expect(
      setupOriginTrusted(
        new Request("http://ploydok.test/auth/setup/password", {
          headers: { origin: "https://evil.example" },
        })
      )
    ).toBe(false)
    expect(
      setupOriginTrusted(
        new Request("http://ploydok.test/auth/setup/password", {
          headers: { origin: env.WEB_ORIGIN },
        })
      )
    ).toBe(true)
  })

  test("still allows a missing Origin outside production", () => {
    mutableEnv.NODE_ENV = "test"
    expect(
      setupOriginTrusted(new Request("http://ploydok.test/auth/setup/password"))
    ).toBe(true)
  })

  test("POST /auth/setup/password rejects a missing Origin in production", async () => {
    mutableEnv.NODE_ENV = "prod"
    const app = new Hono()
    app.route("/", createAuthRouter(makeDb(0)))
    const res = await app.request("/auth/setup/password", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: "owner@example.test",
        display_name: "Owner",
        password: "correct-horse-battery",
      }),
    })
    expect(res.status).toBe(403)
    expect(await res.json()).toMatchObject({
      error: { code: "ORIGIN_NOT_ALLOWED" },
    })
  })

  test("POST /auth/setup/password without a token is 403 when the lock is on", async () => {
    const app = new Hono()
    app.route("/", createAuthRouter(makeDb(0)))
    await bootstrapSetupToken(makeDb(0))
    const res = await app.request("/auth/setup/password", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: env.WEB_ORIGIN,
      },
      body: JSON.stringify({
        email: "owner@example.test",
        display_name: "Owner",
        password: "correct-horse-battery",
      }),
    })
    expect(res.status).toBe(403)
    expect(await res.json()).toMatchObject({
      error: { code: "SETUP_TOKEN_INVALID" },
    })
  })
})
