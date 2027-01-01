// SPDX-License-Identifier: AGPL-3.0-only
import { beforeEach, expect, test, mock } from "bun:test"

const apps = mock(async (): Promise<unknown[]> => [])
const enqueue = mock(async (..._args: unknown[]) => ({}))
mock.module("@ploydok/db/queries", () => ({
  listGitLabAppsByRepo: apps,
  listGitHubAppsByRepo: async () => [],
}))
mock.module("../../src/worker/queues", () => ({
  previewDeploy: { name: "preview.deploy" },
  previewTeardown: { name: "preview.teardown" },
}))
mock.module("../../src/worker/preview-intents", () => ({
  enqueuePreviewIntent: enqueue,
}))
const { handleGitLabMergeRequest } =
  await import("../../src/webhook-handlers/gitlab-merge-request")

beforeEach(() => {
  apps.mockReset()
  enqueue.mockClear()
})

const SHA = "a".repeat(40)
const fixture = {
  id: "app-fixture",
  slug: "docs",
  repo_full_name: "acme/docs",
  branch: "main",
  preview_enabled: true,
  preview_wildcard: "preview.example.test",
  preview_ttl_days: 5,
}

const request = (action: string, attrs: Record<string, unknown> = {}) => ({
  object_kind: "merge_request",
  project: { id: 9, path_with_namespace: "acme/docs" },
  object_attributes: {
    iid: 42,
    action,
    state: action === "close" || action === "merge" ? "closed" : "opened",
    draft: false,
    work_in_progress: false,
    source_branch: "feature",
    target_branch: "main",
    source_project_id: 9,
    target_project_id: 9,
    last_commit: { id: SHA },
    source: { path_with_namespace: "acme/docs" },
    target: { path_with_namespace: "acme/docs" },
    ...attrs,
  },
})

const run = (action: string, attrs?: Record<string, unknown>) =>
  handleGitLabMergeRequest(
    {} as never,
    request(action, attrs) as never,
    "delivery"
  )

test("open enqueues the preview row on mr-<iid>.<wildcard>", async () => {
  apps.mockResolvedValue([fixture])
  await run("open")
  expect(enqueue).toHaveBeenCalledTimes(1)
  expect(enqueue.mock.calls[0]![2]).toMatchObject({
    action: "deploy",
    appId: "app-fixture",
    prNumber: 42,
    headSha: SHA,
    domain: "mr-42.preview.example.test",
    source: "webhook:merge_request",
  })
})

test.each(["reopen", "update"])("%s deploys", async (action) => {
  apps.mockResolvedValue([fixture])
  await run(action)
  expect(enqueue.mock.calls[0]![2]).toMatchObject({ action: "deploy" })
})

test("a merge request from a fork never gets a preview", async () => {
  apps.mockResolvedValue([fixture])
  await run("open", {
    source_project_id: 11,
    source: { path_with_namespace: "mallory/docs" },
  })
  expect(enqueue).not.toHaveBeenCalled()
})

test("a draft, or a merge request aimed at another branch, gets no preview", async () => {
  apps.mockResolvedValue([fixture])
  await run("open", { draft: true })
  await run("open", { target_branch: "release" })
  expect(enqueue).not.toHaveBeenCalled()
})

test("close and merge tear the preview down even after previews are disabled", async () => {
  apps.mockResolvedValue([{ ...fixture, preview_enabled: false }])
  await run("close")
  await run("merge", { state: "merged" })
  expect(enqueue.mock.calls.map((call) => call[2])).toEqual([
    {
      action: "teardown",
      appId: "app-fixture",
      prNumber: 42,
      source: "webhook:merge_request",
    },
    {
      action: "teardown",
      appId: "app-fixture",
      prNumber: 42,
      source: "webhook:merge_request",
    },
  ])
})

test("an update that drafts or retargets the merge request tears the preview down", async () => {
  apps.mockResolvedValue([fixture])
  await run("update", { draft: true })
  await run("update", { target_branch: "release" })
  expect(
    enqueue.mock.calls.map((call) => (call[2] as { action: string }).action)
  ).toEqual(["teardown", "teardown"])
})
