// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "bun:test"
import { CloudflareError } from "../../src/cloudflare/client"
import {
  assertAuthorizeAccepted,
  assertRedirectMatchesEnv,
  cloudflareRedirectUri,
} from "../../src/cloudflare/oauth"

describe("Cloudflare OAuth redirect", () => {
  it("keeps local callbacks on loopback and production callbacks on https", () => {
    expect(() =>
      assertRedirectMatchesEnv("dev", "http://localhost:5173")
    ).not.toThrow()
    expect(() =>
      assertRedirectMatchesEnv("prod", "https://ploydok.example")
    ).not.toThrow()
    expect(() =>
      assertRedirectMatchesEnv("dev", "https://ploydok.example")
    ).toThrow(CloudflareError)
    expect(() =>
      assertRedirectMatchesEnv("prod", "http://localhost:5173")
    ).toThrow(CloudflareError)
    expect(cloudflareRedirectUri("http://localhost:5173", "dev")).toBe(
      "http://localhost:5173/cloudflare/callback"
    )
  })

  it("turns a Cloudflare /oauth/error redirect into CF_OAUTH_REDIRECT", async () => {
    const authorize =
      "https://dash.cloudflare.com/oauth2/auth?redirect_uri=" +
      encodeURIComponent("http://localhost:5173/cloudflare/callback")
    await expect(
      assertAuthorizeAccepted(authorize, async () => {
        return new Response(null, {
          status: 302,
          headers: {
            location:
              "https://dash.cloudflare.com/oauth/error?error=invalid_request&error_description=redirect_uri",
          },
        })
      })
    ).rejects.toMatchObject({
      code: "CF_OAUTH_REDIRECT",
      redirectUri: "http://localhost:5173/cloudflare/callback",
    })
  })

  it("lets a login redirect through", async () => {
    await expect(
      assertAuthorizeAccepted(
        "https://dash.cloudflare.com/oauth2/auth",
        async () =>
          new Response(null, {
            status: 302,
            headers: { location: "https://dash.cloudflare.com/login" },
          })
      )
    ).resolves.toBeUndefined()
  })
})
