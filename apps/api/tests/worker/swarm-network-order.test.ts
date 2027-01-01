// SPDX-License-Identifier: AGPL-3.0-only
import { beforeEach, expect, mock, spyOn, test } from "bun:test"
import {
  AgentService,
  type ListServiceTasksRequest,
  type SwarmEnsureSingleNodeRequest,
  type SwarmServiceSpec,
} from "@ploydok/agent-proto"
import type { Db } from "@ploydok/db"
import { singleNodeSwarmRequest } from "../../src/agent/swarm-init"

const events: string[] = []
let attachFails = false
let existingService = false
let updateState = ""
let failureAction = "rollback"
let restartPolicy = "always"
let createError: object | null = null
let updateError: object | null = null
let volumes: Array<{ hostPath: string; mountPath: string; readOnly: boolean }> = []
let containers: Array<{ id: string; name: string; appId: string; status?: string }> = []
let removeFails = false
let composeNames: string[] | null = null
let sent: SwarmServiceSpec | undefined
const rpc = (event: string, response: object = {}) =>
  (_req: unknown, callback: (error: null, response: object) => void) => {
    events.push(event)
    callback(null, response)
    return {}
  }
/** Records the spec that reaches the agent, or fails like the agent does. */
const apply = (event: string, error: () => object | null) =>
  (req: { spec: SwarmServiceSpec }, callback: (error: object | null, response?: object) => void) => {
    events.push(event)
    sent = req.spec
    const failure = error()
    if (failure) callback(failure)
    else callback(null, {})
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
  serviceCreate: apply("create", () => createError),
  // Compose helpers also pass metadata and a deadline before the callback.
  serviceRemove(req: { serviceName: string }, ...rest: unknown[]) {
    events.push(composeNames ? `remove ${req.serviceName}` : "remove")
    ;(rest.at(-1) as (error: null, response: object) => void)(null, {})
    return {}
  },
  listContainers(req: unknown, callback: (error: null, response: object) => void) {
    return rpc("list", { containers: [...containers] })(req, callback)
  },
  containerStop: rpc("stop"),
  containerStart: rpc("start"),
  containerRemove(req: { containerId: string }, callback: (error: object | null, response?: object) => void) {
    events.push(`rm ${req.containerId}`)
    if (removeFails) callback({ code: 13, details: "device busy" })
    else {
      containers = containers.filter((c) => c.name !== req.containerId)
      callback(null, {})
    }
    return {}
  },
  serviceUpdateImage: apply("update", () => updateError),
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
mock.module("../../src/agent/client.js", () => ({ createAgentClient: () => agent }))
mock.module("../../src/debug/singletons.js", () => ({ getSharedAgent: () => agent }))
mock.module("../../src/services/projects.js", () => ({
  ensureProjectSwarmNetwork: async () => {
    events.push("network")
    return "ploydok-swarm-proj-first"
  },
  ensureProjectDatabasesOnSwarmNetwork: async () => {},
  ensureProjectNetwork: async () => "",
  networksForApp: () => [],
}))
mock.module("../../src/services/app-volumes.js", () => ({
  listRuntimeAppVolumeMounts: async () => volumes,
}))
mock.module("../../src/caddy/attachment.js", () => ({
  ensureCaddyOnProjectNetwork: async () => {
    // A managed Caddy task cannot join an overlay absent from local libnetwork.
    if (!events.includes("healthy")) throw new Error("network not found")
    events.push("attach")
    if (attachFails) throw new Error("attachment failed")
  },
}))
mock.module("../../src/caddy/client.js", () => ({
  CaddyClient: class {
    async removeUpstream() { events.push("unroute") }
    async removeRoute() { events.push("unroute") }
  },
}))
mock.module("../../src/worker/log-bus.js", () => ({ logBus: { publish() {} } }))
mock.module("../../src/worker/logger.js", () => ({ workerLog: { info() {}, warn() {}, debug() {}, error() {} } }))
mock.module("../../src/worker/app-deploy-lock.js", () => ({
  currentDeployLease: () => undefined,
  currentDeployLeaseCondition: () => undefined,
  DeployLeaseLostError: class extends Error {},
  DeployCancelledError: class extends Error {},
  fenceDeploySideEffect: async () => {},
  runOwnedDeployReconciliation: async (action: () => Promise<void>) => action(),
}))

const { listSwarmTasks, runSwarmDeploy, runtimeServiceName, scaleSwarmApp, stopSwarmApp } = await import("../../src/worker/swarm-runner")
const { stoppedUnlessDeleting } = await import("../../src/worker/runner")
const db = {
  select: () => ({ from: () => ({ innerJoin: () => ({ where: () => ({
    limit: async () => [{
      id: "app-1", slug: "first", project_id: "first", owner_id: "owner-1",
      domain: null, replicas: 1, runtime_port: 8080, plan: "custom",
      swarm_service_name: existingService ? "ploydok-app-first" : null,
      swarm_service_names: composeNames,
      failure_action: failureAction, restart_policy: restartPolicy,
      runtime_mode: "swarm", container_id: null,
      healthcheck_path: "/pending", healthcheck_start_period_s: 0,
    }],
  }) }) }) }),
  update: () => ({ set: (values: { swarm_service_names?: null }) => ({ where: () => {
    if (values.swarm_service_names === null) events.push("forget names")
    return {
      returning: async () => {
        events.push("commit")
        return [{ id: "app-1" }]
      },
    }
  } }) }),
} as unknown as Db

beforeEach(() => {
  events.length = 0
  attachFails = false
  existingService = false
  updateState = ""
  failureAction = "rollback"
  restartPolicy = "always"
  createError = null
  updateError = null
  volumes = []
  containers = []
  removeFails = false
  composeNames = null
})
const deploy = (extra: object = {}) =>
  runSwarmDeploy({ appId: "app-1", imageRef: "app:sha", env: {}, db, ...extra })

test("single-node Swarm uses loopback on macOS and Docker discovery on Linux", () => {
  const method = AgentService.swarmEnsureSingleNode
  for (const [platform, expected] of [["darwin", "127.0.0.1"], ["linux", ""]] as const) {
    const bytes = method.requestSerialize(singleNodeSwarmRequest(platform))
    expect(method.requestDeserialize(bytes).advertiseAddr).toBe(expected)
  }
})

/** Reads one app row, whatever the table, and records the stopped status. */
const stopDb = {
  select: () => ({ from: () => ({ where: () => Object.assign(
    Promise.resolve([]),
    { limit: async () => [{
      id: "app-1", slug: "first", service: "web", runtime_mode: "swarm", container_id: null,
    }] }
  ) }) }),
  update: () => ({ set: (values: object) => ({ where: async () => {
    expect(values).toMatchObject({
      status: stoppedUnlessDeleting,
      swarm_service_name: null,
      swarm_service_names: null,
      container_id: null,
    })
    events.push("stopped")
  } }) }),
} as unknown as Db

test("a requested stop clears the runtime before old Swarm tasks drain", async () => {
  await stopSwarmApp("app-1", stopDb)
  expect(events).toEqual(["remove", "list", "unroute", "stopped", "list"])
})

const leftover = { id: "c1", name: "ploydok-app-first-app-1-blue", appId: "app-1" }

test("stop also removes a standalone container left outside the service", async () => {
  containers = [leftover, { id: "c2", name: "ploydok-app-other-app-2-blue", appId: "app-2" }]
  await stopSwarmApp("app-1", stopDb)
  expect(events).toEqual([
    "remove", "list", "stop", `rm ${leftover.name}`, "unroute", "stopped", "list",
  ])
})

test("stop does not report stopped while a standalone container remains", async () => {
  containers = [leftover]
  removeFails = true
  await expect(stopSwarmApp("app-1", stopDb)).rejects.toMatchObject({ details: "device busy" })
  expect(events).not.toContain("stopped")
})

test.each([true, false])("stopApp reports a container that cannot be removed only when strict (%s)", async (strict) => {
  const { stopApp } = await import("../../src/worker/runner")
  removeFails = true
  const dockerDb = {
    select: () => ({ from: () => ({ where: () => Object.assign(
      Promise.resolve([]),
      { limit: async () => [{ id: "app-1", slug: "first" }] }
    ) }) }),
    update: () => ({ set: () => ({ where: async () => { events.push("stopped") } }) }),
  } as unknown as Db
  const run = stopApp("app-1", dockerDb, { strict })
  if (strict) await expect(run).rejects.toMatchObject({ details: "device busy" })
  else await run
  expect(events.filter((event) => event === "unroute" || event === "stopped")).toEqual(
    strict ? [] : ["unroute", "stopped"]
  )
})

test("first Swarm deploy materializes its overlay before attaching ingress", async () => {
  events.length = 0
  attachFails = false
  await runSwarmDeploy({ appId: "app-1", imageRef: "app:sha", env: {}, db })
  expect(events).toEqual(["swarm", "network", "create", "healthy", "attach", "commit", "list"])
})

test("a deployment adopts the service that an interrupted first deployment created", async () => {
  createError = { code: 6, details: "name conflicts with an existing object" }
  updateState = "completed"
  await expect(deploy()).resolves.toMatchObject({ serviceName: "ploydok-app-first-app-1" })
  expect(events).toEqual(["swarm", "network", "create", "update", "healthy", "attach", "commit", "list"])
})

test("a healthy deployment removes the standalone container left outside the service", async () => {
  containers = [leftover]
  await deploy()
  expect(events.slice(-4)).toEqual(["commit", "list", "stop", `rm ${leftover.name}`])
})

test("an app that left Compose keeps only the service it deploys", async () => {
  existingService = true
  updateState = "completed"
  composeNames = ["ploydok-app-first", "ploydok-app-first-db"]
  await deploy()
  expect(events.slice(events.indexOf("commit"))).toEqual([
    "commit", "remove ploydok-app-first-db", "forget names", "list",
  ])
})

test("applies the settings of the release, not those saved for the next deployment", async () => {
  await deploy({ release: {
    runtimePort: 4000, healthcheckPath: "/live", healthcheckPort: null,
    healthcheckIntervalS: 7, healthcheckTimeoutS: 3, healthcheckRetries: 4,
    healthcheckStartPeriodS: 60,
  } })
  expect(sent?.runtimePort).toBe(4000)
  expect(sent?.env.PORT).toBe("4000")
  expect(sent?.healthcheck).toMatchObject({
    intervalSeconds: 7, retries: 4, startPeriodSeconds: 60,
  })
  expect(JSON.stringify(sent?.healthcheck?.test)).toContain("/live")
  await deploy()
  expect(sent?.runtimePort).toBe(8080)
  // A stored 0 means "not set".
  expect(sent?.healthcheck?.startPeriodSeconds).toBe(30)
})

test("passes the restart policy to the service", async () => {
  restartPolicy = "no"
  await deploy()
  expect(sent?.restartCondition).toBe("none")
})

test.each(["rollback", "pause", "continue"])(
  "failure action %s still undoes a healthy rollout that ingress cannot reach",
  async (action) => {
    existingService = true
    attachFails = true
    updateState = "completed"
    failureAction = action
    await expect(deploy()).rejects.toThrow("attachment failed")
    expect(events).toContain("rollback")
  }
)

test.each([[{}, false], [{ requireImage: true }, true]] as const)(
  "failure action pause keeps a rollout that failed on its own, except for a rollback (%o)",
  async (extra, undone) => {
    existingService = true
    updateState = "paused"
    failureAction = "pause"
    await expect(deploy(extra)).rejects.toThrow("update paused")
    expect(events.includes("rollback")).toBe(undone)
  }
)

test("a writable volume stops the old version before the new one starts", async () => {
  await deploy()
  expect(sent?.updateOrder).toBe("start-first")
  volumes = [{ hostPath: "/data", mountPath: "/data", readOnly: true }]
  await deploy()
  expect(sent?.updateOrder).toBe("start-first")
  volumes = [{ hostPath: "/data", mountPath: "/data", readOnly: false }]
  await deploy()
  expect(sent?.updateOrder).toBe("stop-first")
})

test.each([
  [false, "running"],
  [true, "running"],
  [true, "unhealthy"],
] as const)("a container of the former engine never writes next to the service (failure: %s, %s)", async (fails, status) => {
  volumes = [{ hostPath: "/data", mountPath: "/data", readOnly: false }]
  containers = [{ ...leftover, status }]
  attachFails = fails
  const run = deploy()
  if (fails) await expect(run).rejects.toThrow("attachment failed")
  else await run
  expect(events.indexOf("stop")).toBeLessThan(events.indexOf("create"))
  // It serves again only once the failed service is gone.
  expect(events.slice(events.indexOf("attach") + 1)).toEqual(
    fails ? ["remove", "list", "start"] : ["commit", "list", "stop", `rm ${leftover.name}`]
  )
})

test("a service name never ends with a hyphen, which Docker refuses", () => {
  expect(runtimeServiceName({ id: "abcdefgh--xyz", slug: "shop" })).toBe(
    "ploydok-app-shop-abcdefgh"
  )
})

test("a missing image fails without a native rollback to some other version", async () => {
  existingService = true
  updateError = { code: 5, details: "manifest unknown" }
  await expect(deploy({ requireImage: true })).rejects.toThrow(
    "Image app:sha is no longer available, so nothing was changed"
  )
  expect(events).toEqual(["swarm", "network", "update"])
})

test("a writable volume refuses a second replica before the agent is asked", async () => {
  volumes = [{ hostPath: "/data", mountPath: "/data", readOnly: false }]
  await expect(scaleSwarmApp("app-1", 2, stopDb)).rejects.toMatchObject({
    code: "VOLUME_SINGLE_REPLICA",
  })
  expect(events).toEqual([])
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
