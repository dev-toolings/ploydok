// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "bun:test"
import type { Agent } from "../../src/agent"
import { appLogSource, logContainers, serviceLogSource } from "../../src/services/log-provenance"

describe("log provenance", () => {
  it("uses observed names and preserves service endpoint indices", async () => {
    const agent = {
      listContainers: async () => ({
        containers: [
          { id: "id-b", name: "worker" },
          { id: "id-a", name: "web" },
          { id: "other", name: "unrelated" },
        ],
      }),
    } as unknown as Agent
    expect(await logContainers(agent, ["id-a", "missing", "worker"])).toEqual([
      { id: "id-a", name: "web", index: 0 },
      { id: "id-b", name: "worker", index: 2 },
    ])
  })

  it("does not invent provenance when the agent inventory is unavailable", async () => {
    const agent = {
      listContainers: async () => {
        throw new Error("offline")
      },
    } as unknown as Agent
    expect(await logContainers(agent, ["id-a"])).toEqual([])
  })
})

describe("Swarm service log source selection", () => {
  const service = {
    id: "Svc",
    runtime_mode: "swarm" as const,
    swarm_service_names: ["worker", "missing", "web"],
    container_ids: ["stale"],
  }
  const task = {
    kind: "service",
    appId: "Svc",
    serviceId: "Svc",
    status: "running",
    id: "web1",
    name: "web.1.abc",
  }
  const inventory = (containers: Array<typeof task>) =>
    ({
      listContainers: async ({ kindFilter }: { kindFilter: string }) => {
        expect(kindFilter).toBe("service")
        return { containers }
      },
    }) as unknown as Agent

  it("preserves Compose indices and consistently picks a running replica", async () => {
    const tasks = [
      { ...task, id: "web10", name: "web.10.def" },
      { ...task, id: "worker1", name: "worker.1.aaa", status: "stopped" },
      { ...task, id: "worker2", name: "worker.2.bbb" },
      task,
    ]
    for (const order of [tasks, [...tasks].reverse()]) {
      const agent = inventory(order)
      expect(await serviceLogSource(agent, service, 2)).toEqual({
        containerId: "web1",
        containers: [
          { id: "worker2", name: "worker.2.bbb", index: 0 },
          { id: "web1", name: "web.1.abc", index: 2 },
        ],
        index: 2,
      })
      expect(await serviceLogSource(agent, service, 1)).toBeNull()
    }
  })

  it("rejects foreign labels, similar names and stale Docker references", async () => {
    const agent = inventory([
      { ...task, kind: "app" },
      { ...task, appId: "svc" },
      { ...task, serviceId: "svc" },
      { ...task, name: "web-admin.1.abc" },
      { ...task, name: "web.extra.1.abc" },
      { ...task, name: "WEB.1.abc" },
    ])
    expect(await serviceLogSource(agent, service, 2)).toBeNull()
    expect(await serviceLogSource(agent, service, 0)).toBeNull()
  })
})

describe("app log source selection", () => {
  const docker = {
    id: "app-1",
    container_id: "task-a",
    runtime_mode: "docker",
  } as const
  const agent = {
    listContainers: async () => ({
      containers: [
        {
          id: "task-a",
          name: "app.web.1",
          appId: "app-1",
          kind: "app",
          status: "running",
          lastSeenMs: 1,
        },
        {
          id: "task-b",
          name: "app.web.2",
          appId: "app-1",
          kind: "app",
          status: "running",
          lastSeenMs: 2,
        },
        {
          id: "foreign",
          name: "other.web.1",
          appId: "app-2",
          kind: "app",
          status: "running",
          lastSeenMs: 3,
        },
      ],
    }),
  } as unknown as Agent

  it("exposes observed replicas and preserves the existing default container", async () => {
    expect(await appLogSource(agent, docker)).toEqual({
      containers: [
        { id: "task-a", name: "app.web.1", index: 0 },
        { id: "task-b", name: "app.web.2", index: 1 },
      ],
      index: 0,
    })
  })

  it("selects an explicit replica and rejects a container from another app", async () => {
    expect((await appLogSource(agent, docker, "task-b"))?.index).toBe(1)
    expect(await appLogSource(agent, docker, "foreign")).toBeNull()
  })

  it("resolves observed Swarm replicas when there is no stored container reference", async () => {
    const app = {
      ...docker,
      runtime_mode: "swarm",
      container_id: null,
    } as const
    expect((await appLogSource(agent, app))?.index).toBe(1)
  })
})
