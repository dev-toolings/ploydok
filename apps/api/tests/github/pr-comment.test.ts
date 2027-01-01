// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, beforeEach, expect, mock, test } from "bun:test"

let preview: { pr_comment_id: string | null } | null = { pr_comment_id: null }
const saved: Record<string, unknown>[] = []
mock.module("@ploydok/db/queries", () => ({
  getPreviewDeployment: async () => preview,
  updatePreviewDeployment: async (_db: unknown, _id: string, updates: Record<string, unknown>) => {
    saved.push(updates)
  },
}))

const { publishPreviewComment, previewCommentBody } = await import("../../src/github/pr-comment")

type Call = { method: string; url: string; body?: { body: string } }
let calls: Call[] = []
let respond: (call: Call) => { status: number; data: unknown }
const realFetch = globalThis.fetch

beforeEach(() => {
  preview = { pr_comment_id: null }
  saved.length = 0
  calls = []
  respond = () => ({ status: 200, data: [] })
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

const access = async () => ({
  token: "t0k",
  urls: { web: "https://github.com", api: "https://api.github.com" },
})
const publish = (state: "building" | "running" | "failed" | "removed", url?: string) =>
  publishPreviewComment({} as never, {
    previewId: "app-one:pr-7", repoFullName: "acme/docs", prNumber: 7, state, access,
    ...(url ? { url } : {}),
  })

test("creates the comment with its marker and the preview link, then saves its id", async () => {
  respond = (call) =>
    call.method === "POST" ? { status: 201, data: { id: 991 } } : { status: 200, data: [] }
  await publish("running", "https://pr-7.preview.example.test")

  const post = calls.find((call) => call.method === "POST")!
  expect(post.url).toBe("https://api.github.com/repos/acme/docs/issues/7/comments")
  expect(post.body!.body).toBe(
    previewCommentBody("app-one:pr-7", "running", "https://pr-7.preview.example.test")
  )
  expect(post.body!.body).toStartWith("<!-- ploydok-preview:app-one:pr-7 -->")
  expect(post.body!.body).toContain("[Open preview](https://pr-7.preview.example.test)")
  expect(saved).toEqual([{ pr_comment_id: "991" }])
})

test("edits the saved comment instead of posting a second one", async () => {
  preview = { pr_comment_id: "991" }
  await publish("failed")
  expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
    "PATCH https://api.github.com/repos/acme/docs/issues/comments/991",
  ])
  expect(saved).toHaveLength(0)
})

test("recovers an unsaved comment by its marker", async () => {
  respond = (call) =>
    call.method === "GET"
      ? { status: 200, data: [{ id: 5, body: "lgtm" }, { id: 6, body: previewCommentBody("app-one:pr-7", "building") }] }
      : { status: 200, data: {} }
  await publish("running")
  expect(calls.map((call) => call.method)).toEqual(["GET", "PATCH"])
  expect(calls[1]!.url).toEndWith("/issues/comments/6")
  expect(saved).toEqual([{ pr_comment_id: "6" }])
})

test("posts again when the saved comment was deleted", async () => {
  preview = { pr_comment_id: "991" }
  respond = (call) =>
    call.method === "PATCH" ? { status: 404, data: {} } : { status: 201, data: { id: 1200 } }
  await publish("running")
  expect(calls.map((call) => call.method)).toEqual(["PATCH", "POST"])
  expect(saved).toEqual([{ pr_comment_id: "1200" }])
})

test("a refused comment never fails the preview", async () => {
  respond = (call) =>
    call.method === "POST" ? { status: 403, data: { message: "Resource not accessible" } } : { status: 200, data: [] }
  await expect(publish("running")).resolves.toBeUndefined()
  expect(saved).toHaveLength(0)
})

test("a teardown says nothing on a pull request that never had a comment", async () => {
  await publish("removed")
  expect(calls).toHaveLength(0)
})
