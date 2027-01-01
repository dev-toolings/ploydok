// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, describe, expect, mock, test } from "bun:test"

const lookupMock = mock(async (hostname: string) => {
  if (hostname === "public.example.test") {
    return [{ address: "1.1.1.1", family: 4 }]
  }
  if (hostname === "rebind.example.test") {
    return [{ address: "10.0.0.8", family: 4 }]
  }
  if (hostname === "mixed.example.test") {
    return [
      { address: "1.1.1.1", family: 4 },
      { address: "192.168.1.20", family: 4 },
    ]
  }
  throw new Error(`unmocked hostname: ${hostname}`)
})

mock.module("node:dns/promises", () => ({
  lookup: lookupMock,
}))

const {
  fetchSafeOutbound,
  isBlockedIpAddress,
  pinUrlToAddress,
  resolveSafeOutboundUrl,
  SsrfError,
} = await import("../../src/security/ssrf")

describe("isBlockedIpAddress", () => {
  test("blocks loopback, RFC1918, link-local, unspecified, CGNAT, and multicast IPv4", () => {
    for (const address of [
      "127.0.0.1",
      "127.1.2.3",
      "10.0.0.5",
      "172.16.0.1",
      "172.31.255.255",
      "192.168.1.20",
      "169.254.169.254",
      "0.0.0.0",
      "0.1.2.3",
      "100.64.0.1",
      "100.127.255.255",
      "224.0.0.1",
      "239.255.255.255",
    ]) {
      expect(isBlockedIpAddress(address)).toBe(true)
    }
  })

  test("blocks IPv6 loopback, unspecified, ULA, link-local, multicast, and mapped IPv4", () => {
    for (const address of [
      "::1",
      "[::1]",
      "::",
      "[::]",
      "fc00::1",
      "fd12:3456:789a::1",
      "fe80::1",
      "febf::1",
      "ff02::1",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "[::ffff:169.254.169.254]",
      "::ffff:a9fe:a9fe",
    ]) {
      expect(isBlockedIpAddress(address)).toBe(true)
    }
  })

  test("allows public unicast addresses", () => {
    for (const address of [
      "1.1.1.1",
      "8.8.8.8",
      "100.63.255.255",
      "100.128.0.1",
      "172.15.255.255",
      "172.32.0.1",
      "223.255.255.255",
      "2606:4700:4700::1111",
    ]) {
      expect(isBlockedIpAddress(address)).toBe(false)
    }
  })
})

describe("resolveSafeOutboundUrl", () => {
  test("refuses localhost names and private literal addresses", async () => {
    await expect(
      resolveSafeOutboundUrl("https://localhost/hook")
    ).rejects.toBeInstanceOf(SsrfError)
    await expect(
      resolveSafeOutboundUrl("http://127.0.0.1:8080/v2/")
    ).rejects.toBeInstanceOf(SsrfError)
    await expect(
      resolveSafeOutboundUrl("https://[::1]/")
    ).rejects.toBeInstanceOf(SsrfError)
    await expect(
      resolveSafeOutboundUrl("http://0.0.0.0/")
    ).rejects.toBeInstanceOf(SsrfError)
  })

  test("refuses a hostname that resolves to a private or mixed answer", async () => {
    await expect(
      resolveSafeOutboundUrl("https://rebind.example.test/hook")
    ).rejects.toThrow("URL resolves to a blocked private address")
    await expect(
      resolveSafeOutboundUrl("https://mixed.example.test/hook")
    ).rejects.toThrow("URL resolves to a blocked private address")
    expect(lookupMock).toHaveBeenCalledWith("rebind.example.test", {
      all: true,
      verbatim: true,
    })
  })

  test("pins a public hostname to the resolved address", async () => {
    const target = await resolveSafeOutboundUrl(
      "https://public.example.test:8443/v2/"
    )
    expect(target.pinnedAddress).toBe("1.1.1.1")
    expect(pinUrlToAddress(target.url, target.pinnedAddress).hostname).toBe(
      "1.1.1.1"
    )
  })
})

describe("fetchSafeOutbound", () => {
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  test("connects to the pinned IP, keeps Host, and refuses redirects", async () => {
    const fetchMock = mock(
      async (_input: string | URL | Request, _init?: RequestInit) =>
        new Response("{}", { status: 200 })
    )
    globalThis.fetch = fetchMock as never

    await fetchSafeOutbound("https://public.example.test/v2/", {
      redirect: "error",
    })

    expect(fetchMock).toHaveBeenCalledWith(
      "https://1.1.1.1/v2/",
      expect.objectContaining({
        redirect: "error",
        headers: expect.any(Headers),
      })
    )
    const init = fetchMock.mock.calls[0]?.[1]
    const headers = new Headers(init?.headers)
    expect(headers.get("Host")).toBe("public.example.test")
  })

  test("does not fetch a private destination", async () => {
    const fetchMock = mock(async () => new Response("{}", { status: 200 }))
    globalThis.fetch = fetchMock as never

    await expect(
      fetchSafeOutbound("http://169.254.169.254/latest/meta-data/")
    ).rejects.toBeInstanceOf(SsrfError)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
