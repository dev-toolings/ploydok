// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, describe, expect, test } from "bun:test"
import { normalizeRegistryHost, verifyRegistryLogin } from "../../src/services/registry-login"

const GOOD = `Basic ${Buffer.from("alice:good").toString("base64")}`
const servers: Array<ReturnType<typeof Bun.serve>> = []

function registry(handler: (req: Request, origin: string) => Response): string {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req) => handler(req, new URL(req.url).origin),
  })
  servers.push(server)
  return `http://127.0.0.1:${server.port}`
}

afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true)
})

const login = (registryHost: string, password: string) =>
  verifyRegistryLogin({ registryHost, username: "alice", password })

describe("verifyRegistryLogin", () => {
  test("accepts valid credentials on a token registry that refuses Basic on /v2/", async () => {
    const host = registry((req, origin) => {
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
    expect(await login(host, "good")).toBe("accepted")
    expect(await login(host, "bad")).toBe("rejected")
  })

  test("checks Basic registries directly on /v2/", async () => {
    const host = registry((req) =>
      req.headers.get("authorization") === GOOD
        ? new Response("{}")
        : new Response("", {
            status: 401,
            headers: { "www-authenticate": 'Basic realm="registry"' },
          })
    )
    expect(await login(host, "good")).toBe("accepted")
    expect(await login(host, "bad")).toBe("rejected")
  })

  test("does not claim a check when the registry is open or unavailable", async () => {
    expect(await login(registry(() => new Response("{}")), "bad")).toBe(
      "not_required"
    )
    expect(
      await login(registry(() => new Response("", { status: 503 })), "good")
    ).toBe("unreachable")
    expect(await login("http://127.0.0.1:1", "good")).toBe("unreachable")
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
