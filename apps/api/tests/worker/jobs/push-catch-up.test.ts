// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, mock, test } from "bun:test"
import { apps, builds, webhook_deliveries } from "@ploydok/db"
import type { Db } from "@ploydok/db"
import { runPushCatchUpOnce, type PushCatchUpDeps } from "../../../src/worker/jobs/push-catch-up"

const HEAD = "b".repeat(40)
const BASE = "a".repeat(40)
const APP = {
  id: "app-1",
  repo_full_name: "o/r",
  branch: "feat/x",
  github_installation_id: "9",
}

function fakeDb(state: {
  history: Array<{ status: string; commit_sha: string | null }>
  built?: boolean
  received?: boolean
}): Db {
  return {
    select: (columns: Record<string, unknown>) => ({
      from: (table: unknown) => {
        const rows =
          table === apps
            ? [APP]
            : table === builds
              ? "status" in columns
                ? state.history
                : state.built
                  ? [{ id: "b" }]
                  : []
              : table === webhook_deliveries && state.received
                ? [{ id: "d" }]
                : []
        const result = Object.assign(Promise.resolve(rows), {
          where: () => result,
          orderBy: () => result,
          limit: () => result,
        })
        return result
      },
    }),
  } as unknown as Db
}

function deps(files = [{ filename: "src/a.ts" }]) {
  const handlePush = mock(async () => {})
  const paths: string[] = []
  const value = {
    access: async () => ({ token: "t", urls: { web: "", api: "" } }),
    request: async (_access: unknown, _method: string, path: string) => {
      paths.push(path)
      return path.includes("/compare/")
        ? { status: 200, data: { files } }
        : {
            status: 200,
            data: { commit: { sha: HEAD, commit: { message: "fix" } } },
          }
    },
    handlePush,
  } as unknown as PushCatchUpDeps
  return { value, handlePush, paths }
}

const deployed = [{ status: "succeeded", commit_sha: BASE }]

describe("runPushCatchUpOnce", () => {
  test("replays a missed head on the second pass, for this app only", async () => {
    const db = fakeDb({ history: deployed })
    const { value, handlePush, paths } = deps()
    const seen = new Map<string, string>()

    expect(await runPushCatchUpOnce(db, seen, value)).toBe(0)
    expect(handlePush).not.toHaveBeenCalled()
    expect(await runPushCatchUpOnce(db, seen, value)).toBe(1)
    expect(handlePush.mock.calls[0] as unknown[]).toMatchObject([
      db,
      {
        appId: "app-1",
        branch: "feat/x",
        commitSha: HEAD,
        changedFiles: ["src/a.ts"],
      },
      `catch-up:${HEAD}`,
    ])
    expect(paths[0]).toBe("/repos/o/r/branches/feat%2Fx")
  })

  test("lets the push through when GitHub truncates the file list", async () => {
    const { value, handlePush } = deps(
      Array.from({ length: 300 }, (_, i) => ({ filename: `f${i}` }))
    )
    const seen = new Map([["app-1", HEAD]])
    await runPushCatchUpOnce(fakeDb({ history: deployed }), seen, value)
    expect(handlePush.mock.calls[0] as unknown[]).not.toHaveProperty(
      "1.changedFiles"
    )
  })

  test.each([
    ["never deployed", { history: [] }],
    ["running build", { history: [{ status: "running", commit_sha: null }] }],
    ["head already built", { history: deployed, built: true }],
    ["push already received", { history: deployed, received: true }],
  ])("does nothing: %s", async (_name, state) => {
    const { value, handlePush } = deps()
    const seen = new Map([["app-1", HEAD]])
    expect(await runPushCatchUpOnce(fakeDb(state), seen, value)).toBe(0)
    expect(handlePush).not.toHaveBeenCalled()
  })
})
