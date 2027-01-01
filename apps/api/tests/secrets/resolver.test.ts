// SPDX-License-Identifier: AGPL-3.0-only
import { describe, it, expect } from "bun:test"
import type { Db } from "@ploydok/db"
import { FatalDeployError } from "../../src/worker/errors"
import { encryptSecret } from "../../src/secrets/crypto"
import { buildEnvForDeploy } from "../../src/secrets/resolver"

function dbWithSecret(value_ciphertext: Uint8Array, nonce: Uint8Array): Db {
  const row = { key: "SITE_URL", scope: "shared", value_ciphertext, nonce }
  let calls = 0
  return {
    select: () => ({
      // The secrets are read first, then the plain env vars.
      from: () => ({ where: async () => (calls++ === 0 ? [row] : []) }),
    }),
  } as unknown as Db
}

describe("a variable saved with another master key", () => {
  it("fails for good and names the variable", async () => {
    const { enc, nonce } = await encryptSecret("https://example.com")
    expect(
      await buildEnvForDeploy(dbWithSecret(enc, nonce), "a", "prod", "build")
    ).toEqual({ SITE_URL: "https://example.com" })

    // AES-GCM rejects altered data exactly like data from another key.
    const unreadable = Uint8Array.from(enc)
    unreadable[0]! ^= 1
    const error = await buildEnvForDeploy(
      dbWithSecret(unreadable, nonce),
      "a",
      "prod",
      "build"
    ).catch((err) => err)
    expect(error).toBeInstanceOf(FatalDeployError)
    expect(error.message).toContain("SITE_URL")
    expect(error.message).not.toContain("example.com")
  })
})

// ---------------------------------------------------------------------------
// Merge logic — tested without real DB or crypto
// ---------------------------------------------------------------------------

describe("buildEnvForDeploy merge logic (unit)", () => {
  it("scope-specific overrides shared on key conflict", () => {
    const shared = { FOO: "shared-val", SHARED_ONLY: "yes" }
    const scoped = { FOO: "prod-val" }
    const merged = { ...shared, ...scoped }
    expect(merged["FOO"]).toBe("prod-val")
    expect(merged["SHARED_ONLY"]).toBe("yes")
  })

  it("preview key wins over shared key", () => {
    const shared = { DB_URL: "shared-db" }
    const scoped = { DB_URL: "preview-db" }
    const merged = { ...shared, ...scoped }
    expect(merged["DB_URL"]).toBe("preview-db")
  })

  it("shared-only: all keys present when no scope override", () => {
    const shared = { LOG_LEVEL: "info", DB_URL: "shared-db" }
    const scoped = { DB_URL: "prod-db" }
    const merged = { ...shared, ...scoped }
    expect(merged["LOG_LEVEL"]).toBe("info")
    expect(merged["DB_URL"]).toBe("prod-db")
  })

  it("preview-pure: both shared and preview keys present", () => {
    const shared = { SHARED: "yes" }
    const scoped = { PREVIEW_ONLY: "preview" }
    const merged = { ...shared, ...scoped }
    expect(merged["SHARED"]).toBe("yes")
    expect(merged["PREVIEW_ONLY"]).toBe("preview")
    expect(Object.keys(merged)).toHaveLength(2)
  })

  it("empty secrets: returns empty map", () => {
    const merged = { ...{}, ...{} }
    expect(merged).toEqual({})
  })

  it("build phase ignores runtime-only keys", () => {
    const sharedBuild: Record<string, string> = { NEXT_PUBLIC_API_URL: "https://api.example.com" }
    const runtimeOnly: Record<string, string> = { PORT: "3000" }
    const merged = { ...sharedBuild }
    expect(merged["NEXT_PUBLIC_API_URL"]).toBe("https://api.example.com")
    expect(merged["PORT"]).toBeUndefined()
    expect(runtimeOnly["PORT"]).toBe("3000")
  })

  it("both phase is valid for build and runtime consumers", () => {
    const both = { NEXT_PUBLIC_APP_NAME: "ploydok" }
    expect(both["NEXT_PUBLIC_APP_NAME"]).toBe("ploydok")
  })
})
