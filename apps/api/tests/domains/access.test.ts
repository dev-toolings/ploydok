// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, test } from "bun:test"
import { inspectDomainAccess } from "../../src/domains/access"

const answers = (...addresses: string[]) => async () => addresses
const missing = async () => {
  throw new Error("ENODATA")
}

describe("inspectDomainAccess", () => {
  test("a hostname answering only with Cloudflare addresses is proxied", async () => {
    expect(
      await inspectDomainAccess("app.example.com", [
        answers("104.16.1.1"),
        answers("2606:4700::1"),
      ])
    ).toBe("cloudflare")
  })

  test("any other address means visitors reach a server directly", async () => {
    expect(
      await inspectDomainAccess("app.example.com", [
        answers("192.0.2.10"),
        missing,
      ])
    ).toBe("direct")
  })

  test("no answer and local names stay unknown", async () => {
    expect(await inspectDomainAccess("app.example.com", [missing])).toBe(
      "unknown"
    )
    expect(
      await inspectDomainAccess("app.demo.localhost", [answers("127.0.0.1")])
    ).toBe("unknown")
  })
})
