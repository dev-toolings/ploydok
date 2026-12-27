// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "bun:test"
import { cleanup } from "./ghcr-cleanup"
import type { Version } from "./ghcr-retention"

const env = { GITHUB_SHA: "a".repeat(40), DRY_RUN: "true", KEEP_MAIN: "2" }
function fixture() {
  const versions = new Map<string, Version[]>()
  const removed: string[] = []
  return {
    removed,
    list(name: string) {
      if (!versions.has(name))
        versions.set(
          name,
          ["a", "b", "c"].map((id, i) => ({
            id: i + 1,
            name: "sha256:" + id.repeat(64),
            created_at: `2026-01-0${3 - i}T00:00:00Z`,
            metadata: {
              container: {
                tags: ["main-" + id.repeat(7), ...(i === 0 ? ["edge"] : [])],
              },
            },
          }))
        )
      return versions.get(name)!
    },
    inspect() {
      return {}
    },
    async remove(name: string, id: number) {
      removed.push(name + "/" + id)
      versions.set(
        name,
        this.list(name).filter((r) => r.id !== id)
      )
    },
  }
}

describe("GHCR cleanup", () => {
  it("binds the dry run to all five packages, then verifies each result", async () => {
    const r = fixture()
    const plan = await cleanup(r, env)
    expect(r.removed).toEqual([])
    await cleanup(r, { ...env, DRY_RUN: "false", EXPECTED_PLAN: plan })
    expect(r.removed).toEqual([
      "ploydok-api/3",
      "ploydok-web/3",
      "ploydok-agent/3",
      "ploydok-caddy/3",
      "ploydok-adminer/3",
    ])
  })
  it("fails closed on a changed inventory or a missing plan", async () => {
    const r = fixture()
    const plan = await cleanup(r, env)
    r.list("ploydok-adminer")[2]!.id = 8
    for (const expected of ["", plan]) {
      await expect(
        cleanup(r, { ...env, DRY_RUN: "false", EXPECTED_PLAN: expected })
      ).rejects.toThrow("new preview")
    }
    expect(r.removed).toEqual([])
  })
  it("requires the current edge release everywhere", async () => {
    const r = fixture()
    r.list("ploydok-adminer")[0]!.metadata.container.tags[0] = "main-ddddddd"
    await expect(cleanup(r, env)).rejects.toThrow("not promoted")
    expect(r.removed).toEqual([])
  })
})
