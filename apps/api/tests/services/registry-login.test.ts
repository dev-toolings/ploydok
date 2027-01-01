// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, describe, expect, mock, test } from "bun:test"

const lookupMock = mock(async (hostname: string) => {
  if (
    hostname === "registry.example.test" ||
    hostname === "auth.example.test"
  ) {
    return [{ address: "1.1.1.1", family: 4 }]
  }
  if (hostname === "internal.example.test") {
    return [{ address: "10.0.0.9", family: 4 }]
  }
  throw new Error(`unmocked hostname: ${hostname}`)
})

mock.module("node:dns/promises", () => ({
  lookup: lookupMock,
}))

const { normalizeRegistryHost, verifyRegistryLogin } =
  await import("../../src/services/registry-login")

const GOOD = `Basic ${Buffer.from("alice:good").toString("base64")}`
const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

const login = (registryHost: string, password: string) =>
  verifyRegistryLogin({ registryHost, username: "alice", password })

function mockRegistry(
  handler: (req: Request, origin: string) => Response
): void {
  globalThis.fetch = mock(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input))
      const headers = new Headers(init?.headers)
      const host = headers.get("Host") ?? url.host
      const origin = `https://${host}`
      const request = new Request(`${origin}${url.pathname}${url.search}`, {
        headers,
        method: init?.method ?? "GET",
      })
      return handler(request, origin)
    }
  ) as never
}

describe("verifyRegistryLogin", () => {
  test("accepts valid credentials on a token registry that refuses Basic on /v2/", async () => {
    mockRegistry((req, origin) => {
      const url = new URL(req.url)
      if (url.pathname === "/token") {
        const ok =
          req.headers.get("authorization") === GOOD &&
          url.searchParams.get("service") === "hub"
        return new Response("{}", { status: ok ? 200 : 401 })
      }
      return new Response("", {
        status: 401,
        headers: {
          "www-authenticate": `Bearer realm="${origin}/token",service="hub"`,
        },
      })
    })
    expect(await login("registry.example.test", "good")).toBe("accepted")
    expect(await login("registry.example.test", "bad")).toBe("rejected")
  })

  test("checks Basic registries directly on /v2/", async () => {
    mockRegistry((req) =>
      req.headers.get("authorization") === GOOD
        ? new Response("{}")
        : new Response("", {
            status: 401,
            headers: { "www-authenticate": 'Basic realm="registry"' },
          })
    )
    expect(await login("registry.example.test", "good")).toBe("accepted")
    expect(await login("registry.example.test", "bad")).toBe("rejected")
  })

  test("does not claim a check when the registry is open or unavailable", async () => {
    mockRegistry(() => new Response("{}"))
    expect(await login("registry.example.test", "bad")).toBe("not_required")
    mockRegistry(() => new Response("", { status: 503 }))
    expect(await login("registry.example.test", "good")).toBe("unreachable")
    expect(await login("https://1.1.1.1:1", "good")).toBe("unreachable")
  })

  test("refuses private registry hosts without fetching", async () => {
    const fetchMock = mock(async () => new Response("{}"))
    globalThis.fetch = fetchMock as never

    expect(await login("http://127.0.0.1:5000", "good")).toBe("unreachable")
    expect(await login("http://10.0.0.5:5000", "good")).toBe("unreachable")
    expect(await login("http://169.254.169.254", "good")).toBe("unreachable")
    expect(await login("http://0.0.0.0:5000", "good")).toBe("unreachable")
    expect(await login("http://100.64.0.8:5000", "good")).toBe("unreachable")
    expect(await login("internal.example.test", "good")).toBe("unreachable")
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test("refuses a Bearer realm that points at a private host", async () => {
    const fetchMock = mock(async (input: string | URL | Request) => {
      const url = new URL(String(input))
      if (url.pathname === "/v2/" || url.pathname === "/v2") {
        return new Response("", {
          status: 401,
          headers: {
            "www-authenticate":
              'Bearer realm="https://169.254.169.254/token",service="hub"',
          },
        })
      }
      throw new Error(`unexpected fetch ${url}`)
    })
    globalThis.fetch = fetchMock as never

    expect(await login("registry.example.test", "good")).toBe("unreachable")
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

test("normalizeRegistryHost keeps only the registry host", () => {
  expect(normalizeRegistryHost(" https://GHCR.io/v2/ ")).toBe("ghcr.io")
  expect(normalizeRegistryHost("registry.hub.docker.com")).toBe("docker.io")
  expect(normalizeRegistryHost("registry.example.com:5000")).toBe(
    "registry.example.com:5000"
  )
  expect(normalizeRegistryHost("http://10.0.0.5:5000/")).toBe(
    "http://10.0.0.5:5000"
  )
  expect(normalizeRegistryHost("https://a:b@example.com")).toBeNull()
  expect(normalizeRegistryHost("not a host")).toBeNull()
})
