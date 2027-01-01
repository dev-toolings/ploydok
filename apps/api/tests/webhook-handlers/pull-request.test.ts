// SPDX-License-Identifier: AGPL-3.0-only
import { beforeEach, expect, test, mock } from "bun:test"
const apps = mock(async (): Promise<unknown[]> => [])
const enqueue = mock(async (..._args: any[]) => ({}))
mock.module("@ploydok/db/queries", () => ({ listGitHubAppsByRepo: apps }))
mock.module("../../src/worker/queues", () => ({
  previewDeploy: { name: "preview.deploy" }, previewTeardown: { name: "preview.teardown" },
}))
mock.module("../../src/worker/preview-intents", () => ({ enqueuePreviewIntent: enqueue }))
const { handlePullRequest } = await import("../../src/webhook-handlers/pull-request")
beforeEach(() => { apps.mockReset(); enqueue.mockClear() })
const SHA = "a".repeat(40)
const fixture = {
  id: "app-fixture", slug: "docs", repo_full_name: "acme/docs", branch: "main",
  preview_enabled: true, preview_wildcard: "preview.example.test", preview_ttl_days: 5,
}
const request = (action: string, pr: Record<string, unknown> = {}) => ({
  action,
  pull_request: {
    number: 42, state: "open", draft: false,
    head: { sha: SHA, repo: { full_name: "acme/docs" } },
    base: { ref: "main", repo: { full_name: "acme/docs" } },
    ...pr,
  },
  repository: { full_name: "acme/docs" },
})
const run = (action: string, pr?: Record<string, unknown>) =>
  handlePullRequest({} as never, request(action, pr) as never, "delivery")

test("opened enqueues the preview row and immutable deploy intent together", async () => {
  apps.mockResolvedValue([fixture])
  await run("opened")
  expect(enqueue).toHaveBeenCalledTimes(1)
  expect(enqueue.mock.calls[0]![2]).toMatchObject({
    action: "deploy", appId: "app-fixture", prNumber: 42, headSha: SHA,
    domain: "pr-42.preview.example.test", source: "webhook:pull_request",
  })
})

test.each(["reopened", "synchronize", "ready_for_review"])("%s deploys", async (action) => {
  apps.mockResolvedValue([fixture])
  await run(action)
  expect(enqueue.mock.calls[0]![2]).toMatchObject({ action: "deploy" })
})

test("a pull request from a fork never gets a preview", async () => {
  apps.mockResolvedValue([fixture])
  await run("opened", { head: { sha: SHA, repo: { full_name: "mallory/docs" } } })
  await run("synchronize", { head: { sha: SHA, repo: null } })
  expect(enqueue).not.toHaveBeenCalled()
})

test("a draft, or a pull request aimed at another branch, gets no preview", async () => {
  apps.mockResolvedValue([fixture])
  await run("opened", { draft: true })
  await run("opened", { base: { ref: "release", repo: { full_name: "acme/docs" } } })
  expect(enqueue).not.toHaveBeenCalled()
})

test("every GitHub app of the repository gets its own intent", async () => {
  apps.mockResolvedValue([fixture, { ...fixture, id: "app-two", slug: "docs-two" }])
  await run("opened")
  expect(enqueue.mock.calls.map((call) => call[2].appId)).toEqual(["app-fixture", "app-two"])
})

test("closed retains durable teardown even after previews are disabled", async () => {
  apps.mockResolvedValue([{ ...fixture, preview_enabled: false }])
  await run("closed", { state: "closed" })
  expect(enqueue.mock.calls[0]![2]).toEqual({
    action: "teardown", appId: "app-fixture", prNumber: 42, source: "webhook:pull_request",
  })
})

test("converted_to_draft and a retargeted base tear the preview down", async () => {
  apps.mockResolvedValue([fixture])
  await run("converted_to_draft", { draft: true })
  await run("edited", { base: { ref: "release", repo: { full_name: "acme/docs" } } })
  await run("edited")
  expect(enqueue.mock.calls.map((call) => call[2].action)).toEqual(["teardown", "teardown"])
})
