// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "bun:test"
import { githubWebhookUrl, withGitHubWebhook } from "./github-webhook"

describe("GitHub webhook address", () => {
  it.each([
    "https://hooks.example.com",
    "https://hooks.example.com/",
    " https://HOOKS.example.com/github/webhook/ ",
    "https://hooks.example.com/github/webhook",
  ])("normalizes %s to a single webhook path", (input) => {
    expect(githubWebhookUrl(input)).toBe(
      "https://hooks.example.com/github/webhook"
    )
  })

  it("preserves a non-default HTTPS port", () => {
    expect(githubWebhookUrl("https://hooks.example.com:8443")).toBe(
      "https://hooks.example.com:8443/github/webhook"
    )
  })

  it.each([
    "",
    "hooks.example.com",
    "http://hooks.example.com",
    "https://",
    "https://login@hooks.example.com",
    "https://hooks.example.com/a",
    "https://hooks.example.com/github/webhook?query",
    "https://hooks.example.com/#fragment",
    "https://hooks.example.com:70000",
    "https://hooks.example.com:0",
    "https://localhost",
    "https://lab.localhost.",
    "https://dash.lan",
    "https://local.home.arpa",
    "https://test.internal",
    "https://127.1",
    "https://[::1]",
    "https://[::ffff:192.168.10.10]",
    "https://[fe80::1]",
    "https://[fc00::1]",
    "https://169.254.1.1",
    "https://100.64.0.1",
    "https://api.10-7-8-9.sslip.io",
    "https://172.16.0.1.nip.io",
    "https://demo-192-168-1-38.sslip.io",
  ])("excludes %s from the automatic setup", (input) => {
    expect(githubWebhookUrl(input)).toBeNull()
  })
})

describe("GitHub webhook delivery", () => {
  const app = {
    public: false,
    redirect_url: "https://private.internal/github/app/callback",
    setup_url: "https://private.internal/github/app/setup",
    default_permissions: { contents: "read" },
  }
  const enabled = {
    ...app,
    hook_attributes: { url: "https://hooks.example.com/github/webhook" },
    default_events: ["push", "pull_request"],
  }

  it("can route only the webhook through a public hostname", () => {
    expect(withGitHubWebhook(app, "https://hooks.example.com")).toEqual(enabled)
  })

  it("drops the entire event subscription when selecting private delivery", () => {
    expect(withGitHubWebhook(enabled, null)).toEqual(app)
    expect(enabled.hook_attributes.url).toBe(
      "https://hooks.example.com/github/webhook"
    )
  })

  it("never retains an old address after an invalid choice", () => {
    expect(withGitHubWebhook(enabled, "https://localhost")).toEqual(app)
  })
})
