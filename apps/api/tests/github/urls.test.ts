// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "bun:test"
import {
  GITHUB_DOT_COM,
  githubCloneUrl,
  githubUrls,
  parseGitHubBaseUrl,
} from "../../src/github/urls"

describe("parseGitHubBaseUrl", () => {
  it("treats nothing and github.com as the default", () => {
    for (const raw of [undefined, null, "", "  ", "https://github.com", "https://github.com/"]) {
      expect(parseGitHubBaseUrl(raw)).toEqual({ ok: true, baseUrl: null })
    }
  })

  it("keeps the origin of an Enterprise instance", () => {
    expect(parseGitHubBaseUrl(" https://GHE.example.com/ ")).toEqual({
      ok: true,
      baseUrl: "https://ghe.example.com",
    })
  })

  it.each([
    "http://ghe.example.com",
    "https://user:pass@ghe.example.com",
    "https://ghe.example.com/api/v3",
    "https://ghe.example.com?x=1",
    "https://ghe.example.com#frag",
    "https://localhost",
    "https://intranet",
    "https://app.localhost",
    "https://10.0.0.5",
    "https://[::1]",
    "not a url",
  ])("refuses %s", (raw) => {
    expect(parseGitHubBaseUrl(raw)).toEqual({ ok: false })
  })

  it("refuses a value that is not a string", () => {
    expect(parseGitHubBaseUrl(42)).toEqual({ ok: false })
  })
})

describe("githubUrls", () => {
  it("defaults to github.com", () => {
    expect(githubUrls(null)).toBe(GITHUB_DOT_COM)
    expect(githubUrls(undefined).api).toBe("https://api.github.com")
  })

  it("serves the Enterprise Server API under /api/v3", () => {
    expect(githubUrls("https://ghe.example.com")).toEqual({
      web: "https://ghe.example.com",
      api: "https://ghe.example.com/api/v3",
    })
  })

  it("serves the data residency API on the api subdomain", () => {
    expect(githubUrls("https://acme.ghe.com").api).toBe("https://api.acme.ghe.com")
  })
})

describe("githubCloneUrl", () => {
  it("clones from the host of the App", () => {
    expect(githubCloneUrl(GITHUB_DOT_COM, "acme/docs", "t0k")).toBe(
      "https://x-access-token:t0k@github.com/acme/docs.git"
    )
    expect(
      githubCloneUrl(githubUrls("https://ghe.example.com"), "acme/docs", "t0k")
    ).toBe("https://x-access-token:t0k@ghe.example.com/acme/docs.git")
  })
})
