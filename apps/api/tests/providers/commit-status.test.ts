// SPDX-License-Identifier: AGPL-3.0-only
import { describe, it, expect, mock, beforeEach } from "bun:test"
import type { AppForCommitStatus } from "../../src/providers/commit-status"

// ---------------------------------------------------------------------------
// Minimal Redis mock
// ---------------------------------------------------------------------------

let redisSetCalls: Array<{ key: string; returnValue: string | null }> = []
let redisSetReturn: string | null = "OK"

const redisMock = {
  set: mock(async (key: string, ..._args: unknown[]) => {
    redisSetCalls.push({ key, returnValue: redisSetReturn })
    return redisSetReturn
  }),
}

// ---------------------------------------------------------------------------
// Fetch mock — captures calls
// ---------------------------------------------------------------------------

type FetchBody = Record<string, string> | null
let fetchCalls: Array<{ url: string; method: string; body: FetchBody }> = []
let fetchStatus = 201

const origFetch = globalThis.fetch
beforeEach(() => {
  fetchCalls = []
  checkRunAccepted = false
  checkRunCalls = []
  deploymentCalls = []
  deploymentError = null
  redisSetCalls = []
  redisSetReturn = "OK"
  redisMock.set.mockClear()
  ;(globalThis as unknown as Record<string, unknown>)["fetch"] = mock(
    async (url: string, init?: RequestInit) => {
      const body: FetchBody = init?.body
        ? (JSON.parse(init.body as string) as FetchBody)
        : null
      fetchCalls.push({ url, method: init?.method ?? "GET", body })
      return new Response(JSON.stringify({ id: 1 }), { status: fetchStatus })
    }
  )
})

// Restore real fetch after all tests (belt-and-suspenders)
import { afterAll } from "bun:test"
afterAll(() => {
  ;(globalThis as unknown as Record<string, unknown>)["fetch"] = origFetch
})

mock.module("../../src/github/installation-tokens", () => ({
  getInstallationToken: mock(async (_id: string) => "gh-token-xyz"),
  getInstallationAccess: mock(async (_id: string) => ({
    token: "gh-token-xyz",
    urls: { web: "https://github.com", api: "https://api.github.com" },
  })),
}))

// False = the installation may not write checks, so the status is the fallback.
let checkRunAccepted = false
let checkRunCalls: Array<Record<string, unknown>> = []
mock.module("../../src/github/check-runs", () => ({
  syncGitHubCheckRun: mock(
    async (_access: unknown, input: Record<string, unknown>) => {
      checkRunCalls.push(input)
      return checkRunAccepted
    }
  ),
}))

let deploymentCalls: Array<Record<string, unknown>> = []
let deploymentError: Error | null = null
mock.module("../../src/github/deployments", () => ({
  syncGitHubDeployment: mock(
    async (_access: unknown, input: Record<string, unknown>) => {
      deploymentCalls.push(input)
      if (deploymentError) throw deploymentError
    }
  ),
}))

mock.module("../../src/github/app-credentials", () => ({
  decryptField: mock(async (enc: Buffer, _nonce: Buffer) => {
    return enc.toString("utf-8")
  }),
}))

mock.module("../../src/gitlab/connection", () => ({
  resolveGitLabConnection: mock(async () => ({
    accessToken: "gl-access-token",
    provider: {
      postCommitStatus: async (input: {
        owner: string
        repo: string
        sha: string
        state: string
      }) => {
        const state = input.state === "failure" ? "failed" : input.state
        await fetch(
          `https://gitlab.example.com/api/v4/projects/${encodeURIComponent(`${input.owner}/${input.repo}`)}/statuses/${input.sha}?state=${state}`,
          { method: "POST" }
        )
      },
    },
  })),
}))

mock.module("../../src/providers/index", () => ({
  getProvider: (
    kind: "github" | "gitlab",
    ctx: { gitlabInstanceUrl?: string } = {}
  ) => ({
    postCommitStatus: mock(
      async (input: {
        owner: string
        repo: string
        sha: string
        state: string
        context: string
        description?: string
        token: string
      }) => {
        if (kind === "github") {
          await fetch(
            `https://api.github.com/repos/${input.owner}/${input.repo}/statuses/${input.sha}`,
            {
              method: "POST",
              body: JSON.stringify({
                state: input.state,
                context: input.context,
                ...(input.description !== undefined && {
                  description: input.description,
                }),
              }),
            }
          )
          return
        }

        const state = input.state === "failure" ? "failed" : input.state
        const baseUrl = ctx.gitlabInstanceUrl ?? "https://gitlab.com"
        await fetch(
          `${baseUrl}/api/v4/projects/${encodeURIComponent(`${input.owner}/${input.repo}`)}/statuses/${input.sha}?state=${state}`,
          { method: "POST" }
        )
      }
    ),
  }),
}))

mock.module("@ploydok/db/queries", () => ({
  getGitLabConfig: mock(async () => ({
    instance_url: "https://gitlab.example.com",
    client_id: "test-client",
    client_secret_enc: Buffer.from("secret"),
    client_secret_nonce: Buffer.from("nonce"),
    webhook_secret_enc: Buffer.from("wh"),
    webhook_secret_nonce: Buffer.from("whn"),
  })),
  getGitLabTokens: mock(async (_db: unknown, _userId: string) => ({
    user_id: "user1",
    access_token_enc: Buffer.from("gl-access-token"),
    access_token_nonce: Buffer.from("nonce"),
    refresh_token_enc: null,
    refresh_token_nonce: null,
    expires_at: null,
  })),
}))

const dbMock = {} as unknown as import("@ploydok/db").Db
type RedisLike = { set: (...args: unknown[]) => Promise<string | null> }

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("postCommitStatusForApp", () => {
  const shaFixture = "abc123def456"

  function makeGitHubApp(
    overrides: Partial<AppForCommitStatus> = {}
  ): AppForCommitStatus {
    return {
      name: "my-app",
      id: "app1",
      git_provider: "github",
      repo_full_name: "myorg/myrepo",
      github_installation_id: "install-42",
      owner_id: "user1",
      post_commit_status: true,
      ...overrides,
    }
  }

  function makeGitLabApp(
    overrides: Partial<AppForCommitStatus> = {}
  ): AppForCommitStatus {
    return {
      name: "my-app",
      id: "app2",
      git_provider: "gitlab",
      repo_full_name: "myorg/myrepo",
      github_installation_id: null,
      gitlab_credential_user_id: "user1",
      owner_id: "user1",
      post_commit_status: true,
      ...overrides,
    }
  }

  it("sends a check run for a build and no commit status", async () => {
    checkRunAccepted = true
    const { postCommitStatusForApp } = await import("../../src/providers/commit-status")
    await postCommitStatusForApp(
      dbMock,
      redisMock as unknown as import("@ploydok/db").Redis,
      makeGitHubApp(),
      { sha: shaFixture, state: "success", buildId: "build-9" }
    )

    expect(checkRunCalls).toEqual([
      expect.objectContaining({
        repoFullName: "myorg/myrepo",
        sha: shaFixture,
        name: "ploydok/build",
        externalId: "build-9",
        state: "success",
      }),
    ])
    expect(fetchCalls.some((c) => c.url.includes("/statuses/"))).toBe(false)
  })

  it("records the deployment, whose failure keeps the build result", async () => {
    checkRunAccepted = true
    deploymentError = new Error("GitHub down")
    const { postCommitStatusForApp } = await import("../../src/providers/commit-status")
    await postCommitStatusForApp(
      dbMock,
      redisMock as unknown as import("@ploydok/db").Redis,
      makeGitHubApp(),
      { sha: shaFixture, state: "success", buildId: "build-9" }
    )

    expect(deploymentCalls).toMatchObject([
      { environment: "my-app", buildId: "build-9", state: "success" },
    ])
    expect(checkRunCalls).toHaveLength(1)
  })

  it("falls back to the commit status when checks are refused", async () => {
    const { postCommitStatusForApp } = await import("../../src/providers/commit-status")
    await postCommitStatusForApp(
      dbMock,
      redisMock as unknown as import("@ploydok/db").Redis,
      makeGitHubApp(),
      { sha: shaFixture, state: "failure", buildId: "build-9" }
    )

    expect(checkRunCalls).toHaveLength(1)
    expect(
      fetchCalls.find((c) => c.url.includes("/statuses/"))?.body
    ).toMatchObject({ state: "failure", context: "ploydok/build" })
  })

  it("posts pending status to GitHub", async () => {
    const { postCommitStatusForApp } = await import("../../src/providers/commit-status")
    await postCommitStatusForApp(
      dbMock,
      redisMock as unknown as import("@ploydok/db").Redis,
      makeGitHubApp(),
      {
        sha: shaFixture,
        state: "pending",
        description: "Build started",
      }
    )

    const call = fetchCalls.find((c) => c.url.includes("/statuses/"))
    expect(call).toBeDefined()
    expect(call?.url).toContain(`/repos/myorg/myrepo/statuses/${shaFixture}`)
    expect(call?.body).toMatchObject({
      state: "pending",
      context: "ploydok/build",
    })
    expect(redisMock.set).toHaveBeenCalledTimes(1)
  })

  it("posts success status to GitHub with correct state", async () => {
    const { postCommitStatusForApp } = await import("../../src/providers/commit-status")
    await postCommitStatusForApp(
      dbMock,
      redisMock as unknown as import("@ploydok/db").Redis,
      makeGitHubApp(),
      {
        sha: shaFixture,
        state: "success",
        buildNumber: 5,
        durationMs: 12345,
      }
    )

    const call = fetchCalls.find((c) => c.url.includes("/statuses/"))
    expect(call?.body).toMatchObject({ state: "success" })
    expect(call?.body?.description).toMatch(/Build #5/)
  })

  it("posts failure status to GitHub with correct state", async () => {
    const { postCommitStatusForApp } = await import("../../src/providers/commit-status")
    await postCommitStatusForApp(
      dbMock,
      redisMock as unknown as import("@ploydok/db").Redis,
      makeGitHubApp(),
      {
        sha: shaFixture,
        state: "failure",
      }
    )

    const call = fetchCalls.find((c) => c.url.includes("/statuses/"))
    expect(call?.body?.state).toBe("failure")
  })

  it("does not post when post_commit_status is false", async () => {
    const { postCommitStatusForApp } = await import("../../src/providers/commit-status")
    await postCommitStatusForApp(
      dbMock,
      redisMock as unknown as import("@ploydok/db").Redis,
      makeGitHubApp({ post_commit_status: false }),
      { sha: shaFixture, state: "pending" }
    )

    expect(fetchCalls).toHaveLength(0)
    expect(redisMock.set).not.toHaveBeenCalled()
  })

  it("posts to GitLab statuses endpoint with mapped state", async () => {
    const { postCommitStatusForApp } = await import("../../src/providers/commit-status")
    await postCommitStatusForApp(
      dbMock,
      redisMock as unknown as import("@ploydok/db").Redis,
      makeGitLabApp(),
      {
        sha: shaFixture,
        state: "failure",
      }
    )

    const call = fetchCalls.find((c) => c.url.includes("/statuses/"))
    expect(call).toBeDefined()
    expect(call?.url).toContain(`/statuses/${shaFixture}`)
    // GitLab maps failure → failed
    expect(call?.url).toContain("state=failed")
  })

  it("preserves nested GitLab namespaces in commit status paths", async () => {
    const { postCommitStatusForApp } = await import("../../src/providers/commit-status")
    await postCommitStatusForApp(
      dbMock,
      redisMock as unknown as import("@ploydok/db").Redis,
      makeGitLabApp({ repo_full_name: "platform/services/api" }),
      { sha: shaFixture, state: "success" }
    )

    const call = fetchCalls.find((entry) => entry.url.includes("/statuses/"))
    expect(call?.url).toContain(
      `/projects/${encodeURIComponent("platform/services/api")}/statuses/`
    )
  })

  it("skips second identical call within 60s (dedup)", async () => {
    const { postCommitStatusForApp } = await import("../../src/providers/commit-status")
    const app = makeGitHubApp()

    // First call: Redis SETNX returns "OK" (new key)
    redisSetReturn = "OK"
    await postCommitStatusForApp(
      dbMock,
      redisMock as unknown as import("@ploydok/db").Redis,
      app,
      {
        sha: shaFixture,
        state: "pending",
      }
    )
    const firstCount = fetchCalls.length

    // Second call: Redis SETNX returns null (key already exists)
    redisSetReturn = null
    await postCommitStatusForApp(
      dbMock,
      redisMock as unknown as import("@ploydok/db").Redis,
      app,
      {
        sha: shaFixture,
        state: "pending",
      }
    )

    // No additional fetch calls
    expect(fetchCalls.length).toBe(firstCount)
  })

  it("does not contact the provider when the deploy fence rejects", async () => {
    const { postCommitStatusForApp } = await import("../../src/providers/commit-status")
    await expect(
      postCommitStatusForApp(
        dbMock,
        redisMock as unknown as import("@ploydok/db").Redis,
        makeGitHubApp(),
        {
          sha: shaFixture,
          state: "success",
          beforeSend: async () => {
            throw new Error("lease lost")
          },
        }
      )
    ).rejects.toThrow("lease lost")
    expect(fetchCalls).toHaveLength(0)
  })
})
