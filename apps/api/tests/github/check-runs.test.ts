// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, beforeEach, expect, test } from "bun:test"
import { syncGitHubCheckRun } from "../../src/github/check-runs"

type Call = { method: string; url: string; body?: Record<string, unknown> }
let calls: Call[] = []
let respond: (call: Call) => { status: number; data: unknown }
const realFetch = globalThis.fetch

beforeEach(() => {
  calls = []
  respond = () => ({ status: 200, data: { check_runs: [] } })
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const call: Call = { method: init.method ?? "GET", url }
    if (typeof init.body === "string") call.body = JSON.parse(init.body)
    calls.push(call)
    const { status, data } = respond(call)
    return new Response(JSON.stringify(data), { status })
  }) as unknown as typeof fetch
})
afterEach(() => {
  globalThis.fetch = realFetch
})

const access = {
  token: "t0k",
  urls: { web: "https://ghe.example.com", api: "https://ghe.example.com/api/v3" },
}
const sync = (state: "pending" | "success" | "failure" | "error") =>
  syncGitHubCheckRun(access, {
    repoFullName: "acme/docs", sha: "abc123", name: "ploydok/build",
    externalId: "build-9", state, detailsUrl: "https://ploydok.example/apps/a/deployments",
  })

test("creates an in-progress run on the App's own GitHub instance", async () => {
  respond = (call) =>
    call.method === "POST" ? { status: 201, data: { id: 7 } } : { status: 200, data: { check_runs: [] } }
  expect(await sync("pending")).toBe(true)
  expect(calls[0]!.url).toStartWith(
    "https://ghe.example.com/api/v3/repos/acme/docs/commits/abc123/check-runs?"
  )
  expect(calls[1]).toMatchObject({
    method: "POST",
    url: "https://ghe.example.com/api/v3/repos/acme/docs/check-runs",
    body: {
      name: "ploydok/build", external_id: "build-9", head_sha: "abc123",
      status: "in_progress", details_url: "https://ploydok.example/apps/a/deployments",
    },
  })
  expect(calls[1]!.body).not.toHaveProperty("conclusion")
})

test("completes the run of this build, not the one of another build on the same commit", async () => {
  respond = (call) =>
    call.method === "GET"
      ? { status: 200, data: { check_runs: [{ id: 3, external_id: "build-8" }, { id: 4, external_id: "build-9" }] } }
      : { status: 200, data: {} }
  expect(await sync("failure")).toBe(true)
  expect(calls[1]).toMatchObject({
    method: "PATCH",
    url: "https://ghe.example.com/api/v3/repos/acme/docs/check-runs/4",
    body: { status: "completed", conclusion: "failure" },
  })
})

test.each([403, 404])("reports the permission as missing on %i", async (status) => {
  respond = (call) =>
    call.method === "POST" ? { status, data: {} } : { status: 200, data: { check_runs: [] } }
  expect(await sync("success")).toBe(false)
})

test("reports the permission as missing when the listing itself is refused", async () => {
  respond = () => ({ status: 403, data: {} })
  expect(await sync("success")).toBe(false)
  expect(calls).toHaveLength(1)
})

test("throws on a GitHub outage instead of pretending", async () => {
  respond = () => ({ status: 502, data: null })
  await expect(sync("success")).rejects.toThrow("check run listing returned 502")
})
