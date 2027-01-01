// SPDX-License-Identifier: AGPL-3.0-only
import { expect, mock, test } from "bun:test"

let asked = 0
const publicAfter = 3
mock.module("node:dns/promises", () => ({
  resolveNs: async () => ["ns.example.test"],
  resolve4: async () => ["192.0.2.53"],
  // Like the real one: an instance repeats its first "not found" forever.
  Resolver: class {
    private missing = false
    setServers() {}
    async resolve4() {
      if (!this.missing && ++asked >= publicAfter) return ["192.0.2.1"]
      this.missing = true
      throw new Error("ENOTFOUND")
    }
  },
}))
const { waitForAuthoritativeDns } = await import("../../src/cloudflare/propagation")

test("sees a name that becomes public after the first question", async () => {
  expect(
    await waitForAuthoritativeDns(
      "www.example.test",
      "example.test",
      Date.now() + 4_000
    )
  ).toBe(true)
  asked = -1_000
  expect(
    await waitForAuthoritativeDns(
      "www.example.test",
      "example.test",
      Date.now()
    )
  ).toBe(false)
})
