// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from "bun:test"
import { projectSnapshot } from "../../src/services/project-overview"

const app = {
  type: "app" as const,
  id: "one",
  name: "Web",
  detail: null,
  status: "running",
}
const sample = {
  id: "a",
  kind: "app",
  appId: app.id,
  serviceId: "",
  status: "running",
  cpuPct: 20,
  memBytes: 512,
  restartCount: 1,
}

test("sums live replicas, databases and services without unrelated or retired containers", () => {
  const view = projectSnapshot(
    [
      { ...app, replicas: 2 },
      { ...app, type: "database", id: "db" },
      { ...app, type: "service", id: "svc" },
    ],
    [
      sample,
      { ...sample, id: "b" },
      { ...sample, id: "c", kind: "database", appId: "db" },
      { ...sample, id: "d", kind: "service", serviceId: "svc", appId: "" },
      { ...sample, id: "e", kind: "database" },
      { ...sample, id: "f", appId: "foreign" },
      { ...sample, id: "g", status: "stopped" },
    ],
    { a: 10, b: 0, c: 20, d: 30 }
  )
  expect(view.health).toBe("healthy")
  expect(view.usage).toEqual({
    containers: 4,
    cpuPercent: 80,
    memoryBytes: 2048,
    writableBytes: 60,
    restarts: 4,
  })
  expect(view.resources[0]?.usage?.containers).toBe(2)
})

test("keeps unavailable metrics distinct from zero and does not invent a healthy status", () => {
  expect(projectSnapshot([], []).health).toBe("empty")
  expect(projectSnapshot([app], null)).toMatchObject({
    health: "unknown",
    usage: null,
  })
  expect(projectSnapshot([app], []).health).toBe("unknown")
  expect(projectSnapshot([app], [sample]).usage?.writableBytes).toBeNull()
  expect(projectSnapshot([app], [sample], { a: 0 }).usage?.writableBytes).toBe(
    0
  )
  expect(projectSnapshot([{ ...app, status: "stopped" }], []).health).toBe(
    "stopped"
  )
  expect(projectSnapshot([{ ...app, status: "building" }], []).health).toBe(
    "transition"
  )
})

test("reports runtime failures, missing replicas and database health even if others are healthy", () => {
  expect(
    projectSnapshot(
      [app],
      [sample, { ...sample, id: "b", status: "unhealthy" }]
    ).health
  ).toBe("incident")
  expect(projectSnapshot([{ ...app, replicas: 2 }], [sample]).health).toBe(
    "incident"
  )
  expect(
    projectSnapshot(
      [app, { ...app, type: "database", health: "degraded" }],
      [sample]
    ).health
  ).toBe("incident")
  expect(
    projectSnapshot([app, { ...app, type: "service", status: "failed" }], null)
      .health
  ).toBe("incident")
})
