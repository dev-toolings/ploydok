// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "bun:test"
import { encryptSecret } from "../../src/secrets/crypto"
import { decryptEnvVarValue } from "../../src/secrets/env-var-value"
import { FatalDeployError } from "../../src/worker/errors"

describe("decryptEnvVarValue", () => {
  it("decrypts ciphertext written with encryptSecret", async () => {
    const { enc, nonce } = await encryptSecret("postgres://localhost/db")
    expect(
      await decryptEnvVarValue({
        key: "DATABASE_URL",
        value: null,
        value_enc: enc,
        value_nonce: nonce,
      })
    ).toBe("postgres://localhost/db")
  })

  it("falls back to leftover plaintext", async () => {
    expect(
      await decryptEnvVarValue({
        key: "LEGACY",
        value: "still-plain",
        value_enc: null,
        value_nonce: null,
      })
    ).toBe("still-plain")
  })

  it("fails fatally when ciphertext cannot be decrypted", async () => {
    const { enc, nonce } = await encryptSecret("secret")
    const unreadable = Buffer.from(enc)
    unreadable[0]! ^= 1
    const error = await decryptEnvVarValue(
      {
        key: "API_SECRET",
        value: null,
        value_enc: unreadable,
        value_nonce: nonce,
      },
      { fatal: true }
    ).catch((err) => err)
    expect(error).toBeInstanceOf(FatalDeployError)
    expect(error.message).toContain("API_SECRET")
    expect(error.message).not.toContain("secret")
  })
})
