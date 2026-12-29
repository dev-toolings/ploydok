// SPDX-License-Identifier: AGPL-3.0-only
import { expect, mock, spyOn, test } from "bun:test"
import {
  AgentService,
  type ListServiceTasksRequest,
  type SwarmEnsureSingleNodeRequest,
} from "@ploydok/agent-proto"
import type { Db } from "@ploydok/db"
import { singleNodeSwarmRequest } from "../agent/swarm-init"

const events: string[] = []
let attachFails = false
let existingService = false
let updateState = ""
const rpc = (event: string, response: object = {}) =>
  (_req: unknown, callback: (error: null, response: object) => void) => {
    events.push(event)
    callback(null, response)
    return {}
  }
const agent = {
  swarmEnsureSingleNode(
    req: SwarmEnsureSingleNodeRequest,
    callback: (error: null, response: object) => void
  ) {
    const method = AgentService.swarmEnsureSingleNode
    const decoded = method.requestDeserialize(method.requestSerialize(req))
    expect(decoded).toEqual(singleNodeSwarmRequest())
    return rpc("swarm")(req, callback)
  },
  serviceCreate: rpc("create"),
  serviceRemove: rpc("remove"),
  listContainers: rpc("drain", { containers: [] }),
  serviceUpdateImage: rpc("update"),
  serviceRollback: rpc("rollback"),
  listServiceTasks(_req: unknown, callback: (error: null, response: object) => void) {
    return rpc("healthy", {
      updateState,
      updateMessage: "update rolled back due to healthcheck failure",
      tasks: [{ id: "task-1", status: "running", error: "", running: true, healthStatus: "healthy", matchesServiceSpec: true, desiredState: "running", slot: 1 }],
    })(_req, callback)
  },
  close() {},
}
mock.module("../agent/client.js", () => ({ createAgentClient: () => agent }))
mock.module("../debug/singletons.js", () => ({ getSharedAgent: () => agent }))
mock.module("../services/projects.js", () => ({
  ensureProjectSwarmNetwork: async () => {
    events.push("network")
    return "ploydok-swarm-proj-first"
  },
  ensureProjectDatabasesOnSwarmNetwork: async () => {},
  ensureProjectNetwork: async () => "",
  networksForApp: () => [],
}))
mock.module("../services/app-volumes.js", () => ({
  listRuntimeAppVolumeMounts: async () => [],
}))
mock.module("../caddy/attachment.js", () => ({
  ensureCaddyOnProjectNetwork: async () => {
    // A managed Caddy task cannot join an overlay absent from local libnetwork.
    if (!events.includes("healthy")) throw new Error("network not found")
    events.push("attach")
    if (attachFails) throw new Error("attachment failed")
  },
}))
mock.module("../caddy/client.js", () => ({
  CaddyClient: class {
    async removeUpstream() { events.push("unroute") }
  },
}))
mock.module("./log-bus.js", () => ({ logBus: { publish() {} } }))
mock.module("./logger.js", () => ({ workerLog: { info() {}, warn() {}, debug() {}, error() {} } }))
mock.module("./app-deploy-lock.js", () => ({
  currentDeployLease: () => undefined,
  currentDeployLeaseCondition: () => undefined,
  DeployLeaseLostError: class extends Error {},
  fenceDeploySideEffect: async () => {},
  runOwnedDeployReconciliation: async (action: () => Promise<void>) => action(),
}))

const { listSwarmTasks, runSwarmDeploy, stopSwarmApp } = await import("./swarm-runner")
const db = {
  select: () => ({ from: () => ({ innerJoin: () => ({ where: () => ({
    limit: async () => [{
      id: "app-1", slug: "first", project_id: "first", owner_id: "owner-1",
      domain: null, replicas: 1, runtime_port: 8080, plan: "custom",
      swarm_service_name: existingService ? "ploydok-app-first" : null,
    }],
  }) }) }) }),
  update: () => ({ set: () => ({ where: () => ({
    returning: async () => {
      events.push("commit")
      return [{ id: "app-1" }]
    },
  }) }) }),
} as unknown as Db

test("single-node Swarm uses loopback on macOS and Docker discovery on Linux", () => {
  const method = AgentService.swarmEnsureSingleNode
  for (const [platform, expected] of [["darwin", "127.0.0.1"], ["linux", ""]] as const) {
    const bytes = method.requestSerialize(singleNodeSwarmRequest(platform))
    expect(method.requestDeserialize(bytes).advertiseAddr).toBe(expected)
  }
})

test("a requested stop clears the runtime before old Swarm tasks drain", async () => {
  events.length = 0
  const stopDb = {
    select: () => ({ from: () => ({ where: () => ({
      limit: async () => [{ service: "web" }],
    }) }) }),
    update: () => ({ set: (values: object) => ({ where: async () => {
      expect(values).toMatchObject({
        status: "stopped",
        swarm_service_name: null,
        swarm_service_names: null,
        container_id: null,
      })
      events.push("stopped")
    } }) }),
  } as unknown as Db
  await stopSwarmApp("app-1", stopDb)
  expect(events).toEqual(["remove", "unroute", "stopped", "drain"])
})

test.each([true, false])("stopApp reports a container that cannot be removed only when strict (%s)", async (strict) => {
  const { stopApp } = await import("./runner")
  events.length = 0
  const stopDb = {
    select: () => ({ from: () => ({ where: () => ({
      limit: async () => [{ id: "app-1", slug: "first" }],
    }) }) }),
    update: () => ({ set: () => ({ where: async () => { events.push("stopped") } }) }),
  } as unknown as Db
  // No agent listens there, so every stop and removal fails.
  const run = stopApp("app-1", stopDb, { strict, agentSocketPath: "/nonexistent/agent.sock" })
  if (strict) await expect(run).rejects.toThrow("UNAVAILABLE")
  else await run
  expect(events).toEqual(strict ? [] : ["unroute", "stopped"])
})

test("first Swarm deploy materializes its overlay before attaching ingress", async () => {
  events.length = 0
  attachFails = false
  await runSwarmDeploy({ appId: "app-1", imageRef: "app:sha", env: {}, db })
  expect(events).toEqual(["swarm", "network", "create", "healthy", "attach", "commit"])
})

test("an ingress attachment failure still removes the newly created service", async () => {
  events.length = 0
  attachFails = true
  await expect(
    runSwarmDeploy({ appId: "app-1", imageRef: "app:sha", env: {}, db })
  ).rejects.toThrow("attachment failed")
  expect(events).toEqual(["swarm", "network", "create", "healthy", "attach", "remove"])
})

test("a Swarm automatic rollback fails deploy without toggling the service back to the failed spec", async () => {
  events.length = 0
  attachFails = false
  existingService = true
  updateState = "rollback_completed"
  try {
    await expect(
      runSwarmDeploy({ appId: "app-1", imageRef: "app:bad", env: {}, db })
    ).rejects.toThrow("update rollback_completed: update rolled back due to healthcheck failure")
    expect(events).toEqual(["swarm", "network", "update", "healthy"])
  } finally {
    existingService = false
    updateState = ""
  }
})

test("runtime reads select the serving task per slot after an automatic rollback", async () => {
  const taskDb = {
    select: () => ({ from: () => ({ where: () => ({
      limit: async () => [{ service: "web", replicas: 3 }],
    }) }) }),
  } as unknown as Db
  const serving = {
    id: "serving", slot: 1, desiredState: "running", running: true,
    matchesServiceSpec: true, healthStatus: "healthy",
  }
  const failed = {
    id: "failed", slot: 1, desiredState: "shutdown", running: false,
    matchesServiceSpec: false, healthStatus: "unhealthy",
  }
  const replica = { ...serving, slot: 2, id: "replica" }
  const rejected = { ...failed, slot: 3, id: "rejected", matchesServiceSpec: true }
  const latest = [failed, replica, rejected]
  const history = [
    ...latest,
    serving,
    { ...serving, slot: 2, id: "draining", desiredState: "shutdown" },
    { ...serving, slot: 3, id: "old-spec", matchesServiceSpec: false },
  ]
  const list = spyOn(agent, "listServiceTasks").mockImplementation((req, callback) => {
    const request = req as ListServiceTasksRequest
    callback(null, {
      updateState: "rollback_completed",
      tasks: request.includeHistory ? history : latest,
    })
    return {}
  })
  try {
    const tasks = await listSwarmTasks("app-1", taskDb)
    expect(tasks.map((task) => task.id)).toEqual(["serving", "replica", "rejected"])
    expect(list.mock.calls[0]?.[0]).toEqual({ serviceName: "web", includeHistory: true })
  } finally {
    list.mockRestore()
  }
})

test("runtime drops a failed slot after scale-down only when all requested replicas are present", async () => {
  let replicas = 3
  const taskDb = {
    select: () => ({ from: () => ({ where: () => ({
      limit: async () => [{ service: "web", replicas }],
    }) }) }),
  } as unknown as Db
  const active = { desiredState: "running", running: true, matchesServiceSpec: true }
  const list = spyOn(agent, "listServiceTasks").mockImplementation((_req, callback) => {
    callback(null, {
      updateState: "",
      tasks: [
        { id: "removed", slot: 3, desiredState: "shutdown", running: false, status: "failed", matchesServiceSpec: true },
        { ...active, slot: 2, id: "second" },
        { ...active, slot: 1, id: "first" },
      ],
    })
    return {}
  })
  try {
    const ids = async () => (await listSwarmTasks("app-1", taskDb)).map((task) => task.id)
    expect(await ids()).toEqual(["removed", "second", "first"])
    replicas = 2
    expect(await ids()).toEqual(["second", "first"])
  } finally {
    list.mockRestore()
  }
})

test("runtime health reflects discovery without exporting private agent fields", async () => {
  const taskDb = {
    select: () => ({ from: () => ({ where: () => ({
      limit: async () => [{ service: "web", replicas: 3 }],
    }) }) }),
  } as unknown as Db
  const list = spyOn(agent, "listServiceTasks").mockImplementation((_req, callback) => {
    callback(null, {
      updateState: "completed",
      tasks: ["missing", "ready", "pending"].map((serviceBinding, i) => ({
        id: "worker-" + i, slot: i + 1, desiredState: "running", running: true,
        matchesServiceSpec: true, healthStatus: "healthy", serviceBinding, error: "",
      })),
    })
    return {}
  })
  try {
    const tasks = await listSwarmTasks("app-1", taskDb)
    expect(tasks.map((task) => task.healthStatus)).toEqual(["unhealthy", "healthy", "starting"])
    expect(tasks[0]?.error).toContain("service discovery")
    expect(tasks.some((task) => "serviceBinding" in task)).toBe(false)
  } finally {
    list.mockRestore()
  }
})
