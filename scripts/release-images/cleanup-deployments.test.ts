// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from "bun:test"
import { cleanup } from "./cleanup-deployments"

const path = "repos/dev-toolings/ploydok/deployments"
const environment = "image-release"
const base = 8_900_000_000
const pause = async () => {}

function fixture(count: number) {
  const entries = Array.from({ length: count }, (_, i) => ({
    id: base + i,
    created_at: "2026-12-29T16:00:00Z",
    environment,
    original_environment: environment,
    production_environment: false,
    transient_environment: false,
    task: "deploy",
  }))
  const states = new Map<number, string>()
  const writes: string[] = []
  function api(...args: string[]) {
    if (args[0] === "--paginate") {
      expect(args).toEqual([
        "--paginate",
        "--slurp",
        path + "?environment=image-release&per_page=100",
      ])
      return JSON.stringify([
        entries.slice(0, 100),
        entries.slice(100, 200),
        entries.slice(200),
      ])
    }
    const route = args[0] === "--method" ? args[2]! : args[0]!
    const id = Number(route.split("/")[4])
    const index = entries.findIndex((entry) => entry.id === id)
    if (index < 0) throw new Error("Unexpected deployment")
    const url = path + "/" + id
    const state = states.get(id) ?? "success"
    if (args.length === 1 && route === url + "/statuses?per_page=1")
      return JSON.stringify([{ state, environment }])
    writes.push(args[1] + " " + id)
    if (args[1] === "POST") {
      expect(args).toEqual([
        "--method",
        "POST",
        url + "/statuses",
        "-f",
        "state=inactive",
        "-F",
        "auto_inactive=false",
      ])
      states.set(id, "inactive")
      return JSON.stringify({ state: "inactive", environment })
    }
    expect(args).toEqual(["--method", "DELETE", url])
    expect(state).toBe("inactive")
    entries.splice(index, 1)
    return ""
  }
  return { entries, states, writes, api }
}

it("keeps the newest ten by date then ID across pages, including failed jobs", async () => {
  const f = fixture(204)
  f.entries[0]!.created_at = "2026-12-29T16:01:00Z"
  f.states.set(base, "failure")
  f.states.set(base + 1, "inactive")
  f.states.set(base + 2, "error")
  f.entries.push({ ...f.entries[0]!, id: base + 999, environment: "staging" })
  const retained = [
    base,
    ...Array.from({ length: 9 }, (_, i) => base + 203 - i),
  ]
  expect(await cleanup(f.api, pause)).toEqual({ removed: 194, retained })
  expect(f.writes).toHaveLength(2 * 194 - 1)
  expect(f.entries.at(-1)?.environment).toBe("staging")
  f.writes.length = 0
  expect(await cleanup(f.api, pause)).toEqual({ removed: 0, retained })
  expect(f.writes).toHaveLength(0)
})

it("leaves a shorter history untouched", async () => {
  const f = fixture(5)
  expect((await cleanup(f.api, pause)).removed).toBe(0)
  expect(f.writes).toHaveLength(0)
})

it("resumes a failed delete without posting another status", async () => {
  const f = fixture(11)
  const interrupted = (...args: string[]) => {
    if (args[1] === "DELETE") throw new Error("Rejected")
    return f.api(...args)
  }
  await expect(cleanup(interrupted, pause)).rejects.toThrow("Rejected")
  expect((await cleanup(f.api, pause)).removed).toBe(1)
  expect(f.writes).toEqual(["POST " + base, "DELETE " + base])
})

it("protects non-terminal jobs and production records", async () => {
  for (const state of ["queued", "pending", "in_progress", "unknown"]) {
    const f = fixture(11)
    f.states.set(base, state)
    await expect(cleanup(f.api, pause)).rejects.toThrow("no terminal status")
    expect(f.writes).toHaveLength(0)
  }
  const f = fixture(11)
  f.entries[0]!.production_environment = true
  await expect(cleanup(f.api, pause)).rejects.toThrow("Protected deployment")
  expect(f.writes).toHaveLength(0)
})

it("rejects duplicated pages before any mutation", async () => {
  const f = fixture(101)
  f.entries[100]!.id = base
  await expect(cleanup(f.api, pause)).rejects.toThrow("duplicate")
  expect(f.writes).toHaveLength(0)
})

it("detects an unconfirmed deactivation or an ineffective delete", async () => {
  const f = fixture(11)
  await expect(
    cleanup((...args) => (args[1] === "POST" ? "{}" : f.api(...args)), pause)
  ).rejects.toThrow("Cannot confirm")
  expect(f.writes).toHaveLength(0)
  await expect(
    cleanup((...args) => (args[1] === "DELETE" ? "" : f.api(...args)), pause)
  ).rejects.toThrow("differ")
})
