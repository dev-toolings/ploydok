// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, mock } from "bun:test"

const handleMr = mock(async (..._args: unknown[]) => undefined)
mock.module("../../src/webhook-handlers/gitlab-merge-request", () => ({
  handleGitLabMergeRequest: handleMr,
}))
const { handleGitLabWebhook, verifyGitLabToken } =
  await import("../../src/gitlab/webhook")

describe("verifyGitLabToken", () => {
  it("accepts a byte-for-byte matching token", () => {
    expect(verifyGitLabToken("secret-123", "secret-123")).toBe(true)
  })

  it("rejects mismatches", () => {
    expect(verifyGitLabToken("secret-123", "SECRET-123")).toBe(false)
    expect(verifyGitLabToken("secret-123", "secret-122")).toBe(false)
  })

  it("rejects missing inputs", () => {
    expect(verifyGitLabToken(null, "secret-123")).toBe(false)
    expect(verifyGitLabToken("", "secret-123")).toBe(false)
    expect(verifyGitLabToken("secret-123", "")).toBe(false)
  })

  it("rejects tokens of different length (without leaking timing)", () => {
    expect(verifyGitLabToken("short", "longer-secret")).toBe(false)
  })
})

describe("handleGitLabWebhook", () => {
  it("dispatches Merge Request Hook to the preview handler", async () => {
    handleMr.mockClear()
    const payload = { object_kind: "merge_request" }
    await handleGitLabWebhook({} as never, "Merge Request Hook", payload, "d1")
    expect(handleMr).toHaveBeenCalledTimes(1)
    expect(handleMr.mock.calls[0]![1]).toBe(payload)
    expect(handleMr.mock.calls[0]![2]).toBe("d1")
  })

  it("still ignores unrelated GitLab events", async () => {
    handleMr.mockClear()
    await handleGitLabWebhook(
      {} as never,
      "Note Hook",
      { object_kind: "note" },
      "d2"
    )
    expect(handleMr).not.toHaveBeenCalled()
  })
})
