// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "bun:test"
import { EventEmitter } from "node:events"
import type { AgentClient, ListContainersResponse, ListServiceTasksResponse, SwarmTaskSnapshot } from "@ploydok/agent-proto"
import { describeTasks, rolloutTimeoutMs, swarmRestartCondition, taskForLogs, taskIsHealthy, waitForAppContainersGone, waitForServiceHealthy } from "../../src/worker/swarm-runner"

function task(
  overrides: Partial<SwarmTaskSnapshot> = {}
): SwarmTaskSnapshot {
  return {
    id: "task-1",
    serviceName: "ploydok-app-demo",
    containerId: "container-1",
    slot: 1,
    image: "example/app:latest",
    desiredState: "running",
    status: "running",
    nodeId: "node-1",
    error: "",
    ...overrides,
  }
}

describe("taskIsHealthy", () => {
  it("does not publish an app until Swarm advertises its endpoint", () => {
    const running = task({ running: true, healthStatus: "healthy" })
    expect(taskIsHealthy({ ...running, serviceBinding: "pending" })).toBe(false)
    expect(taskIsHealthy({ ...running, serviceBinding: "missing" })).toBe(false)
    expect(taskIsHealthy({ ...running, serviceBinding: "ready" })).toBe(true)
  })

  it("requires a running task and the explicit healthy health status", () => {
    expect(
      taskIsHealthy(task({ running: true, healthStatus: "healthy" }))
    ).toBe(true)
    expect(
      taskIsHealthy(task({ running: false, healthStatus: "healthy" }))
    ).toBe(false)
    expect(
      taskIsHealthy(task({ running: true, healthStatus: "starting" }))
    ).toBe(false)
    expect(
      taskIsHealthy(task({ running: true, healthStatus: "unhealthy" }))
    ).toBe(false)
  })

  it("does not treat a running task without a healthy check as healthy", () => {
    expect(taskIsHealthy(task({ running: true, status: "running" }))).toBe(
      false
    )
    expect(
      taskIsHealthy(
        task({ running: true, status: "Up 1s (unhealthy)" })
      )
    ).toBe(false)
  })

  it("accepts a running task without a check only when health is not configured", () => {
    const runningWithoutCheck = task({
      running: true,
      status: "running",
      healthStatus: "none",
    })

    expect(taskIsHealthy(runningWithoutCheck, false)).toBe(true)
    expect(taskIsHealthy(runningWithoutCheck, true)).toBe(false)
    expect(
      taskIsHealthy(
        task({ running: true, status: "running", healthStatus: "unhealthy" }),
        false
      )
    ).toBe(false)
    expect(
      taskIsHealthy(
        task({ running: true, status: "running", healthStatus: "starting" }),
        false
      )
    ).toBe(false)
  })

  it("accepts the legacy Docker status format when no health field exists", () => {
    expect(
      taskIsHealthy(
        task({ running: true, status: "Up 1s (healthy)", healthStatus: undefined })
      )
    ).toBe(true)
    expect(
      taskIsHealthy(
        task({ running: false, status: "Up 1s (healthy)", healthStatus: undefined })
      )
    ).toBe(false)
    expect(
      taskIsHealthy(
        task({ status: "Up 1s (healthy)", healthStatus: undefined })
      )
    ).toBe(true)
  })
})

describe("rollout failure details", () => {
  const snapshot = (over: Partial<SwarmTaskSnapshot>): SwarmTaskSnapshot => ({
    id: "mrvw6cnw9x01sfgge6le3javl",
    serviceName: "ploydok-app-x",
    containerId: "952cf57a8488",
    slot: 1,
    image: "registry/app:sha",
    desiredState: "running",
    status: "Exited (1)",
    nodeId: "node",
    error: "",
    ...over,
  })

  it("summarizes each task instead of dumping the snapshot", () => {
    expect(
      describeTasks([
        snapshot({ state: "exited", running: false, exitCode: 1 }),
        snapshot({ id: "abcdefabcdefabcdef", state: "running", running: true, healthStatus: "unhealthy", error: "probe failed" }),
      ])
    ).toBe(
      "task mrvw6cnw9x01 state=exited exit=1; task abcdefabcdef state=running health=unhealthy error=probe failed"
    )
    expect(describeTasks([])).toBe("no task scheduled")
  })

  it("reads the logs of the stopped container first", () => {
    const running = snapshot({ containerId: "running", running: true, healthStatus: "starting" })
    const crashed = snapshot({ containerId: "crashed", running: false })
    const pending = snapshot({ containerId: "" })
    expect(taskForLogs([pending, running, crashed])?.containerId).toBe("crashed")
    expect(taskForLogs([pending])).toBeUndefined()
  })
})

// Each poll models a manager snapshot, independently of the local container order.
describe("Swarm rollout convergence", () => {
  const healthy = (overrides: Partial<SwarmTaskSnapshot> = {}) => task({
    running: true, healthStatus: "healthy", matchesServiceSpec: true,
    ...overrides,
  })
  function agentFor(snapshots: ListServiceTasksResponse[]) {
    let polls = 0
    const stopped: string[] = []
    const agent = {
      containerStop(req: { containerId: string }, callback: (err: null, result: object) => void) {
        stopped.push(req.containerId)
        callback(null, {})
        return {}
      },
      listServiceTasks(_req: unknown, callback: (err: null, result: ListServiceTasksResponse) => void) {
        callback(null, snapshots[Math.min(polls++, snapshots.length - 1)]!)
        return {}
      },
      containerLogs() {
        const stream = Object.assign(new EventEmitter(), { cancel() {} })
        queueMicrotask(() => {
          stream.emit("data", { line: "last rollout container output" })
          stream.emit("end")
        })
        return stream
      },
    } as unknown as InstanceType<typeof AgentClient>
    return { agent, stopped, polls: () => polls }
  }
  const wait = (agent: InstanceType<typeof AgentClient>, extra = {}) => waitForServiceHealthy({
    agent, serviceName: "ploydok-app-demo", replicas: 1, channel: "test",
    timeoutMs: 1_000, pollMs: 1, expectUpdate: true, ...extra,
  })

  it("rejects old healthy tasks alongside a new unhealthy task, even for the same image", async () => {
    const { agent } = agentFor([{
      updateState: "completed",
      tasks: [healthy({ matchesServiceSpec: false }), healthy({
        id: "new-task", healthStatus: "unhealthy", error: "port 81: connection refused",
      })],
    }])
    await expect(wait(agent, { timeoutMs: 30 })).rejects.toThrow("health=unhealthy error=port 81: connection refused")
  })

  it("fails automatic rollback and paused states with manager and task failure details", async () => {
    for (const updateState of ["rollback_started", "rollback_completed", "paused", "rollback_paused"]) {
      const fixture = agentFor([{
        updateState, updateMessage: "update rolled back due to task failure",
        tasks: [healthy(), healthy({
          id: "failed-task", running: false, matchesServiceSpec: false,
          healthStatus: "unhealthy", error: "health probe port 81 refused",
        })],
      }])
      const failure = await wait(fixture.agent).catch((error: Error) => error)
      expect(failure).toBeInstanceOf(Error)
      expect(String(failure)).toContain(`update ${updateState}: update rolled back due to task failure`)
      expect(String(failure)).toContain("health probe port 81 refused")
      expect(String(failure)).toContain("last rollout container output")
      expect(fixture.polls()).toBe(1)
    }
  })

  it("accepts a fresh create without UpdateStatus once its desired replicas are healthy", async () => {
    const snapshot = { updateState: "", tasks: [healthy()] }
    const { agent } = agentFor([snapshot])
    expect(await wait(agent, { expectUpdate: false })).toBe(snapshot)
  })

  it("lets a transient registration settle without stopping a task", async () => {
    const ready = { updateState: "", tasks: [healthy({ serviceBinding: "ready" })] }
    const fixture = agentFor([
      { updateState: "", tasks: [healthy({ serviceBinding: "pending" })] },
      { updateState: "", tasks: [healthy({ serviceBinding: "missing" })] },
      ready,
    ])
    expect(await wait(fixture.agent, { expectUpdate: false, repairBinding: true })).toBe(ready)
    expect(fixture.stopped).toEqual([])
  })

  it("leaves tasks under Swarm rollout monitoring alone even after repeated missing reports", async () => {
    const tasks = [healthy({ serviceBinding: "missing" })]
    const ready = { updateState: "completed", tasks: [healthy({ serviceBinding: "ready" })] }
    for (const updateState of ["", "updating"]) {
      const monitored = { updateState, tasks }
      const fixture = agentFor([monitored, monitored, { updateState: "completed", tasks }, ready])
      expect(await wait(fixture.agent, { repairBinding: true })).toBe(ready)
      expect(fixture.stopped).toEqual([])
    }
  })

  it("can still repair an unpublished task on first creation without an update status", async () => {
    const missing = { updateState: "", tasks: [healthy({ serviceBinding: "missing" })] }
    const ready = { updateState: "", tasks: [healthy({
      id: "new", containerId: "replacement", serviceBinding: "ready",
    })] }
    const fixture = agentFor([missing, missing, ready])
    expect(await wait(fixture.agent, { expectUpdate: false, repairBinding: true })).toBe(ready)
    expect(fixture.stopped).toEqual(["container-1"])
  })

  it("replaces only the confirmed unadvertised task once and waits for its successor", async () => {
    const unbound = healthy({ serviceBinding: "missing" })
    const snapshot = { updateState: "completed", tasks: [
      unbound,
      healthy({ slot: 2, id: "serving", containerId: "good", serviceBinding: "ready" }),
      healthy({ slot: 3, containerId: "stale", matchesServiceSpec: false, serviceBinding: "missing" }),
    ] }
    const ready = { updateState: "completed", tasks: [
      healthy({ id: "new", containerId: "replacement", serviceBinding: "ready" }), snapshot.tasks[1]!,
    ] }
    const fixture = agentFor([snapshot, snapshot, snapshot, ready])
    expect(await wait(fixture.agent, { replicas: 2, repairBinding: true })).toBe(ready)
    expect(fixture.stopped).toEqual(["container-1"])
  })

  it("does not keep recycling a broken slot, or restart tasks on a read-only check", async () => {
    const missing = { updateState: "completed", tasks: [healthy({ serviceBinding: "missing" })] }
    const second = { updateState: "completed", tasks: [healthy({
      serviceBinding: "missing", id: "new", containerId: "replacement",
    })] }
    for (const repairBinding of [true, false]) {
      const fixture = agentFor([missing, missing, second])
      await expect(wait(fixture.agent, { repairBinding, timeoutMs: 45 })).rejects.toThrow("binding=missing")
      expect(fixture.stopped).toEqual(repairBinding ? ["container-1"] : [])
    }
  })

  it("waits for update completion and all desired replica slots before succeeding", async () => {
    const desired = healthy({ id: "new-task" })
    const snapshot = { updateState: "completed", tasks: [desired, healthy({ slot: 2 })] }
    const fixture = agentFor([
      { updateState: "updating", tasks: snapshot.tasks },
      { updateState: "completed", tasks: [desired, healthy({ id: "duplicate-slot" })] },
      snapshot,
    ])
    expect(await wait(fixture.agent, { replicas: 2 })).toBe(snapshot)
    expect(fixture.polls()).toBe(3)
  })

  it("fails closed when the agent cannot report rollout status", async () => {
    const { agent } = agentFor([{ tasks: [healthy()] }])
    await expect(wait(agent)).rejects.toThrow("upgrade the agent")
  })
})

describe("service settings", () => {
  it("waits as long as the slowest rollout the user can configure", () => {
    const base = {
      replicas: 1, parallelism: 1, delayS: 10, monitorS: 30,
      stopGraceS: 10, startPeriodS: 30, intervalS: 5, retries: 6,
    }
    expect(rolloutTimeoutMs(base)).toBe(180_000)
    // Two batches of 370 s (30 + 5 * 6 + 10 + 300), then the monitor window.
    expect(
      rolloutTimeoutMs({ ...base, replicas: 3, parallelism: 2, delayS: 300 })
    ).toBe(770_000)
  })

  it("maps the stored restart policy to its Swarm condition", () => {
    expect(
      ["no", "on-failure", "always", "unless-stopped"].map(swarmRestartCondition)
    ).toEqual(["none", "on-failure", "any", "any"])
  })
})

describe("waitForAppContainersGone", () => {
  function agentListing(snapshots: Array<Array<{ name: string; appId?: string }>>): Pick<AgentClient, "listContainers"> {
    let call = 0
    return {
      listContainers: ((_req: unknown, cb: (err: Error | null, res: ListContainersResponse) => void) => {
        const batch = snapshots[Math.min(call, snapshots.length - 1)] ?? []
        call++
        cb(null, {
          containers: batch.map((c) => ({ id: c.name, name: c.name, appId: c.appId ?? "", kind: "app" })),
        } as unknown as ListContainersResponse)
      }) as unknown as AgentClient["listContainers"],
    }
  }

  it("returns once the service task containers have disappeared", async () => {
    const agent = agentListing([
      [{ name: "ploydok-app-demo.1.task1", appId: "demo" }, { name: "ploydok-app-other.1.x", appId: "other" }],
      [{ name: "ploydok-app-other.1.x", appId: "other" }],
    ])
    const result = await waitForAppContainersGone({
      agent,
      appId: "demo",
      serviceNames: ["ploydok-app-demo"],
      pollMs: 1,
    })
    expect(result).toEqual({ gone: true, remaining: [] })
  })

  it("reports the containers still present when the deadline passes", async () => {
    const agent = agentListing([[{ name: "ploydok-app-demo.1.stuck" }]])
    const result = await waitForAppContainersGone({
      agent,
      appId: "demo",
      serviceNames: ["ploydok-app-demo"],
      timeoutMs: 5,
      pollMs: 1,
    })
    expect(result).toEqual({ gone: false, remaining: ["ploydok-app-demo.1.stuck"] })
  })

  // The agent filters on ploydok.kind before answering.
  it.each([
    ["service", false],
    [undefined, true],
  ] as const)("asks the agent for kind %s and sees a marketplace task accordingly", async (kind, gone) => {
    const requests: unknown[] = []
    const agent = {
      listContainers: ((req: { kindFilter: string }, cb: (err: Error | null, res: ListContainersResponse) => void) => {
        requests.push(req)
        const all = [{ name: "svc-stack-web.1.abc", appId: "svc-1", kind: "service" }]
        cb(null, { containers: all.filter((c) => c.kind === req.kindFilter) } as unknown as ListContainersResponse)
      }) as unknown as AgentClient["listContainers"],
    }
    const result = await waitForAppContainersGone({
      agent, appId: "svc-1", serviceNames: [], ...(kind ? { kind } : {}), timeoutMs: 0, pollMs: 1,
    })
    expect(requests).toEqual([{ kindFilter: kind ?? "app" }])
    expect(result.gone).toBe(gone)
  })
})
