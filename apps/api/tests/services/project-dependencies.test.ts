// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from "bun:test"
import { matchDependencies } from "../../src/services/project-dependencies"

test("deduplicates runtime origins and never serializes their contents", () => {
  const app = {
    type: "app" as const,
    id: "front",
    name: "Frontend",
    status: "running",
    detail: null,
    hosts: ["front.local"],
  }
  const api = { ...app, id: "api", hosts: ["api.local", "api-swarm"] }
  const store = {
    ...app,
    type: "database" as const,
    id: "sql",
    hosts: ["db.local"],
  }
  const queue = {
    ...app,
    type: "service" as const,
    id: "jobs",
    hosts: ["jobs.local"],
  }
  const refs = new Map([
    [
      "front",
      [
        "https://api.local/path?hidden=test",
        "http://api-swarm:8080",
        "http://front.local",
        "https://api.local.example",
        "https://other.invalid",
        "not a URL",
      ],
    ],
    ["api", ["postgres://db.local/site", "http://jobs.local"]],
  ])
  const links = [
    { app_id: "api", database_id: "sql" },
    { app_id: "api", database_id: "foreign" },
  ]
  expect(matchDependencies([app, api, store, queue], refs, links)).toEqual([
    { source: "app:front", target: "app:api", kind: "runtime" },
    { source: "app:api", target: "database:sql", kind: "database" },
    { source: "app:api", target: "service:jobs", kind: "runtime" },
  ])
  expect(matchDependencies([app, store], refs, links)).toEqual([])
  expect(
    matchDependencies([app, api, { ...api, id: "alias" }], refs, [])
  ).toEqual([])
})
