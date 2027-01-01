// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, describe, expect, it } from "bun:test"
import { syncGitHubDeployment } from "../../src/github/deployments"

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})

const access = {
  token: "t",
  urls: { web: "https://github.com", api: "https://api.github.com" },
}
const input = {
  repoFullName: "o/r",
  sha: "a".repeat(40),
  environment: "web",
  buildId: "b1",
}

function github(existing: unknown[], listStatus = 200) {
  const writes: Array<{ path: string; body: Record<string, unknown> }> = []
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (init?.method === "GET")
      return Response.json(existing, { status: listStatus })
    writes.push({
      path: new URL(url).pathname,
      body: JSON.parse(String(init?.body)),
    })
    return Response.json({ id: 7 }, { status: 201 })
  }) as typeof fetch
  return writes
}

describe("syncGitHubDeployment", () => {
  it("creates the deployment of a new build without merging or waiting", async () => {
    const writes = github([{ id: 3, payload: { ploydok_build: "other" } }])
    await syncGitHubDeployment(access, { ...input, state: "pending" })
    expect(writes.map((write) => write.path)).toEqual([
      "/repos/o/r/deployments",
      "/repos/o/r/deployments/7/statuses",
    ])
    expect(writes[0]!.body).toMatchObject({
      auto_merge: false,
      required_contexts: [],
      payload: { ploydok_build: "b1" },
    })
    expect(writes[1]!.body["state"]).toBe("in_progress")
  })

  it("updates the deployment of the same build", async () => {
    const writes = github([{ id: 3, payload: '{"ploydok_build":"b1"}' }])
    await syncGitHubDeployment(access, { ...input, state: "success" })
    expect(writes).toEqual([
      {
        path: "/repos/o/r/deployments/3/statuses",
        body: { state: "success" },
      },
    ])
  })

  it("stays silent when the permission was not accepted", async () => {
    const writes = github([], 403)
    await syncGitHubDeployment(access, { ...input, state: "success" })
    expect(writes).toEqual([])
  })
})
