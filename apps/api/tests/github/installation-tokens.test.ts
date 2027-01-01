// SPDX-License-Identifier: AGPL-3.0-only
import { afterAll, beforeEach, describe, expect, it, mock } from "bun:test"
import * as realDb from "@ploydok/db"
import * as realQueries from "@ploydok/db/queries"
import * as realAppCredentials from "../../src/github/app-credentials"
import * as realJwt from "../../src/github/jwt"

let currentConfig: { app_id: string; pem_enc: Buffer; pem_nonce: Buffer } | null =
  null
let configReads = 0
const ownerWrites: Array<{ id: string; login: string; type: string }> = []

mock.module("@ploydok/db", () => ({
  ...realDb,
  createDb: () => ({}),
}))

mock.module("@ploydok/db/queries", () => ({
  ...realQueries,
  setGitHubAppOwner: async (
    _db: unknown,
    id: string,
    owner: { login: string; type: string }
  ) => {
    ownerWrites.push({ id, ...owner })
  },
  getGitHubAppConfigForInstallation: async () => {
    configReads += 1
    return currentConfig
  },
}))

mock.module("../../src/github/app-credentials", () => ({
  ...realAppCredentials,
  decryptAppPrivateKey: async () => "private-key",
}))

mock.module("../../src/github/jwt", () => ({
  ...realJwt,
  signAppJwt: (_pem: string, appId: string) => `jwt:${appId}`,
}))

const {
  evictAllInstallationTokens,
  evictInstallationToken,
  fillMissingGitHubAppOwners,
  getInstallationToken,
} = await import("../../src/github/installation-tokens")

const realFetch = globalThis.fetch
let issuedTokens: string[] = []
let fetchCalls = 0
let onFetch: (() => void) | null = null

beforeEach(() => {
  currentConfig = {
    app_id: "app-1",
    pem_enc: Buffer.from("ciphertext"),
    pem_nonce: Buffer.from("nonce"),
  }
  configReads = 0
  issuedTokens = ["token-1", "token-2"]
  fetchCalls = 0
  onFetch = null
  evictAllInstallationTokens()
  globalThis.fetch = mock(async () => {
    const token = issuedTokens[fetchCalls] ?? `token-${fetchCalls + 1}`
    fetchCalls += 1
    onFetch?.()
    return new Response(
      JSON.stringify({ token, expires_at: "2099-01-01T00:00:00Z" }),
      { status: 201, headers: { "content-type": "application/json" } }
    )
  }) as unknown as typeof fetch
})

afterAll(() => {
  globalThis.fetch = realFetch
})

describe("getInstallationToken cache fencing", () => {
  it("never serves a cached token after the App config is deleted", async () => {
    expect(await getInstallationToken("42")).toBe("token-1")
    currentConfig = null

    await expect(getInstallationToken("42")).rejects.toThrow(
      "No GitHub App owns this installation"
    )
    expect(fetchCalls).toBe(1)
    expect(configReads).toBe(3)
  })

  it("invalidates a cached token when app_id changes", async () => {
    expect(await getInstallationToken("42")).toBe("token-1")
    currentConfig = {
      app_id: "app-2",
      pem_enc: Buffer.from("new-ciphertext"),
      pem_nonce: Buffer.from("new-nonce"),
    }

    expect(await getInstallationToken("42")).toBe("token-2")
    expect(fetchCalls).toBe(2)
    expect(configReads).toBe(4)
  })

  it("invalidates a cached token when the same App is re-imported", async () => {
    expect(await getInstallationToken("42")).toBe("token-1")
    currentConfig = {
      app_id: "app-1",
      pem_enc: Buffer.from("replacement-ciphertext"),
      pem_nonce: Buffer.from("replacement-nonce"),
    }

    expect(await getInstallationToken("42")).toBe("token-2")
    expect(fetchCalls).toBe(2)
    expect(configReads).toBe(4)
  })

  it("keeps the cached token when the current app_id is unchanged", async () => {
    expect(await getInstallationToken("42")).toBe("token-1")
    expect(await getInstallationToken("42")).toBe("token-1")

    expect(fetchCalls).toBe(1)
    expect(configReads).toBe(3)
  })

  it("does not expose a fresh token when config is deleted during fetch", async () => {
    onFetch = () => {
      currentConfig = null
    }

    await expect(getInstallationToken("42")).rejects.toThrow(
      "configuration changed"
    )
    expect(fetchCalls).toBe(1)
    expect(configReads).toBe(2)
  })
})

describe("fillMissingGitHubAppOwners", () => {
  it("records the owner GitHub reports and skips Apps that already have one", async () => {
    ownerWrites.length = 0
    const requested: string[] = []
    globalThis.fetch = mock(async (input: string | URL | Request) => {
      requested.push(String(input))
      return new Response(
        JSON.stringify({ owner: { login: "MakFly", type: "User" } }),
        { status: 200, headers: { "content-type": "application/json" } }
      )
    }) as unknown as typeof fetch
    const legacy = {
      id: "singleton",
      app_id: "app-1",
      owner_login: null,
      owner_type: null,
    }
    const known = {
      id: "ghapp_org",
      app_id: "app-2",
      owner_login: "dev-toolings",
      owner_type: "Organization",
    }

    const apps = await fillMissingGitHubAppOwners([legacy, known] as never)

    expect(requested).toEqual(["https://api.github.com/app"])
    expect(ownerWrites).toEqual([
      { id: "singleton", login: "MakFly", type: "User" },
    ])
    expect(apps.map((app) => app.owner_login)).toEqual([
      "MakFly",
      "dev-toolings",
    ])
  })

  it("keeps a null owner when GitHub cannot describe the App", async () => {
    ownerWrites.length = 0
    globalThis.fetch = mock(
      async () => new Response("{}", { status: 401 })
    ) as unknown as typeof fetch

    const [app] = await fillMissingGitHubAppOwners([
      { id: "singleton", app_id: "app-1", owner_login: null },
    ] as never)

    expect(app?.owner_login).toBeNull()
    expect(ownerWrites).toHaveLength(0)
  })
})

describe("token cache eviction", () => {
  it("exports per-installation and global eviction helpers", () => {
    expect(typeof evictInstallationToken).toBe("function")
    expect(typeof evictAllInstallationTokens).toBe("function")
  })
})
