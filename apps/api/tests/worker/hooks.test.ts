// SPDX-License-Identifier: AGPL-3.0-only
import { describe, it, expect, mock, beforeEach } from "bun:test"
import { runPreDeployHook, runPostDeployHook, HookFailedError } from "../../src/worker/hooks"
import type { HookContext } from "../../src/worker/hooks"
import type { Agent } from "../../src/agent/index.js"
import { AgentError, GrpcStatus } from "../../src/agent/errors"
import { logBus } from "../../src/worker/log-bus"
import { Metadata } from "@grpc/grpc-js"
import { classifyAgentError, FatalDeployError } from "../../src/worker/errors"

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeAgent(opts: {
  exitCode?: number
  createFail?: boolean
  startFail?: boolean
  ignored?: boolean
  state?: object
}): Agent {
  const { exitCode = 0, createFail = false, startFail = false } = opts

  let command: string[] = []
  return {
    containerCreate: createFail
      ? mock(() => Promise.reject(new Error("create failed")))
      : mock(async (req: { command: string[] }) => {
          command = req.command
          return { containerId: "a".repeat(64) }
        }),
    containerStart: startFail
      ? mock(() => Promise.reject(new Error("start failed")))
      : mock(() => Promise.resolve({})),
    containerStop: mock(() => Promise.resolve({})),
    containerRemove: mock(() => Promise.resolve({})),
    containerExec: mock(() => { throw new Error("exec raced entrypoint") }),
    containerLogs: mock(async function* () {
      // Start returned before the entrypoint completed. Only its CMD sees READY.
      await Promise.resolve()
      if (opts.ignored || command[0] !== "sh") return
      const result = Bun.spawnSync(["sh", "-c", 'export READY=yes; exec "$@"', "entrypoint", ...command], {
        env: { PATH: "/usr/bin:/bin", TOKEN: "secret-value" },
      })
      for (const stream of ["stdout", "stderr"] as const) {
        for (const line of result[stream].toString().trimEnd().split("\n")) {
          if (line) yield { stream, line, timestamp: "" }
        }
      }
    }),
    inspectContainerHealth: mock(async () => ({
      containerMissing: false, state: "exited", running: false, exitCode, ...opts.state,
    })),
    ensureProjectNetwork: mock(() => Promise.resolve("ploydok-proj-1")),
  } as unknown as Agent
}

function makeDb(): import("@ploydok/db").Db {
  // Minimal fake db — ensureProjectNetwork reads from projects table
  const rows = [{ network_name: "ploydok-proj-1" }]
  return {
    select: mock(() => ({
      from: mock(() => ({
        where: mock(() => ({
          limit: mock(() => Promise.resolve(rows)),
        })),
      })),
    })),
    update: mock(() => ({
      set: mock(() => ({
        where: mock(() => Promise.resolve([])),
      })),
    })),
    insert: mock(() => ({
      values: mock(() => Promise.resolve([])),
    })),
  } as unknown as import("@ploydok/db").Db
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

// We mock ensureProjectNetwork to avoid real DB calls
import * as projectsMod from "../../src/services/projects.js"

beforeEach(() => {
  mock.restore()
})

describe("runPreDeployHook", () => {
  it("satisfies strict agent create and lifecycle rules for both hook phases", async () => {
    for (const run of [runPreDeployHook, runPostDeployHook]) {
      for (const appId of ["vAabMU-x0H0WQxlqV9J1-", "A_".repeat(100), "___"]) {
        const names: string[] = []
        const agent = makeAgent({})
        const create = agent.containerCreate.bind(agent)
        agent.containerCreate = mock(async (req) => {
          names.push(req.name)
          expect(req.name).toMatch(/^ploydok-[a-z0-9][a-z0-9-]{0,62}$/)
          expect(req.name).not.toContain("--")
          // Mirror StrictValidator create rules with the installer registry allowlist.
          expect(req.image).toBe("127.0.0.1:5000/app:tag")
          expect(req.labels).toMatchObject({
            "ploydok.app_id": appId,
            "ploydok.owner_id": "owner-1",
            "ploydok.kind": "hook",
          })
          expect(req.volumes).toEqual([])
          expect(req.ports).toEqual([])
          expect(req.healthcheck).toBeUndefined()
          expect(req.network).toBe("ploydok-proj-1")
          expect(req.networks).toEqual([req.network])
          expect(req.user).toBe("")
          expect(req.resourceLimits).toEqual({ cpu: 0.5, memoryBytes: 268435456, pidsLimit: 100 })
          expect(req.resourceLimits!.cpu).toBeLessThanOrEqual(4)
          expect(req.resourceLimits!.memoryBytes).toBeLessThanOrEqual(8 * 1024 ** 3)
          return create(req)
        })
        const stored: string[] = []
        const buildId = crypto.randomUUID()
        const onLog = (line: string) => {
          stored.push(line)
          logBus.publish(`build:${buildId}`, line)
        }
        const result = await run({
          db: makeDb(), agent, appId, ownerId: "owner-1", projectId: "proj-1",
          imageRef: "127.0.0.1:5000/app:tag", env: { TOKEN: "secret-value" }, buildId, onLog,
        }, 'echo "$READY $TOKEN"; echo warning >&2', 60)
        if (run === runPostDeployHook) expect(result).toEqual({ ok: true })
        expect(names).toHaveLength(1)
        const phase = run === runPreDeployHook ? "pre" : "post"
        expect(logBus.replay(`build:${buildId}`).map((entry) => entry.line)).toEqual(stored)
        expect(stored.filter(line => line.includes("yes"))).toEqual([`[hook:${phase}] yes [REDACTED]`])
        expect(stored).toContain(`[hook:${phase}] [stderr] warning`)
        expect(stored).toContain(`[hook:${phase}] exited with code 0`)
        expect(stored.join(" ")).not.toMatch(/secret-value|echo|TOKEN/)
        const containerId = "a".repeat(64)
        expect(agent.containerStart).toHaveBeenCalledWith({ containerId })
        expect(agent.containerExec).not.toHaveBeenCalled()
        expect(agent.containerLogs).toHaveBeenCalledWith({ containerId, follow: true, sinceUnix: 0, tail: 0 })
        expect(agent.inspectContainerHealth).toHaveBeenCalledWith({ containerId })
        expect(agent.containerStop).toHaveBeenCalledWith({ containerId, timeoutSeconds: 2 })
        expect(agent.containerRemove).toHaveBeenCalledWith({ containerId, force: true, removeVolumes: false })
      }
    }
  })

  function context(agent: Agent): HookContext {
    return {
      db: makeDb(), agent, appId: "app-1", ownerId: "owner-1", projectId: "proj-1",
      imageRef: "127.0.0.1:5000/app:tag", env: {}, buildId: "bld-1",
    }
  }

  it("masks numeric flags without corrupting migration versions or counts", async () => {
    const output: string[] = []
    await runPreDeployHook({
      ...context(makeAgent({})),
      env: { DEBUG: "0", ENABLED: "1" },
      onLog: (line) => output.push(line),
    }, "echo '211 migrations Version20261225163502 flags=0,1'", 60)
    expect(output).toContain("[hook:pre] 211 migrations Version20261225163502 flags=[REDACTED],[REDACTED]")
  })

  it("fails closed on ignored CMD, missing container or unavailable terminal state", async () => {
    for (const options of [
      { ignored: true }, { state: { containerMissing: true } }, { state: { state: "running" } },
      { state: { exitCode: undefined } }, { state: { exitCode: -1 } }, { startFail: true },
    ]) {
      const agent = makeAgent(options)
      await expect(runPreDeployHook(context(agent), "true", 60)).rejects.toThrow()
      expect(agent.containerRemove).toHaveBeenCalledTimes(1)
    }
  })

  it("names the entrypoint when an older agent starts the application instead", async () => {
    const run = runPreDeployHook(context(makeAgent({ ignored: true })), "true", 60)
    await expect(run).rejects.toThrow("hook command did not start: the image entrypoint did not run it")
  })

  it("cancels a silent log follower on timeout and removes the container", async () => {
    const agent = makeAgent({})
    const close = mock(async () => ({ done: true as const, value: undefined }))
    agent.containerLogs = mock(() => ({
      [Symbol.asyncIterator]: () => ({ next: () => new Promise<never>(() => {}), return: close }),
    }))
    await expect(runPreDeployHook(context(agent), "true", 0.01)).rejects.toThrow("timed out")
    expect(close).toHaveBeenCalledTimes(1)
    expect(agent.containerStop).toHaveBeenCalledTimes(1)
    expect(agent.containerRemove).toHaveBeenCalledTimes(1)
  })

  it("preserves agent policy refusals as fatal errors through the hook wrapper", async () => {
    const refusal = new AgentError(Object.assign(new Error("policy refusal"), {
      code: GrpcStatus.INVALID_ARGUMENT,
      details: "container_name_prefix",
      metadata: new Metadata(),
    }))
    const agent = makeAgent({})
    agent.containerCreate = mock(async () => { throw refusal })
    let caught: unknown
    try {
      await runPreDeployHook({
        db: makeDb(), agent, appId: "app-1", ownerId: "owner-1", projectId: "proj-1",
        imageRef: "127.0.0.1:5000/app:tag", env: {}, buildId: "bld-1",
      }, "echo hello", 60)
    } catch (err) {
      caught = err
    }
    expect((caught as Error).cause).toBe(refusal)
    expect(classifyAgentError(caught)).toBeInstanceOf(FatalDeployError)
  })

  it("resolves when hook exits 0", async () => {
    mock.module("../../src/projects.js", () => ({
      ensureProjectNetwork: mock(() => Promise.resolve("ploydok-proj-1")),
    }))

    const agent = makeAgent({ exitCode: 0 })
    const ctx: HookContext = {
      db: makeDb(),
      agent,
      appId: "app-1",
      ownerId: "owner-1",
      projectId: "proj-1",
      imageRef: "127.0.0.1:5000/app-1:abc",
      env: { NODE_ENV: "production" },
      buildId: "bld-1",
    }

    await expect(runPreDeployHook(ctx, "echo hello", 60)).resolves.toBeUndefined()
  })

  it("throws HookFailedError when hook exits non-zero", async () => {
    mock.module("../../src/projects.js", () => ({
      ensureProjectNetwork: mock(() => Promise.resolve("ploydok-proj-1")),
    }))

    const agent = makeAgent({ exitCode: 1 })
    const ctx: HookContext = {
      db: makeDb(),
      agent,
      appId: "app-1",
      ownerId: "owner-1",
      projectId: "proj-1",
      imageRef: "127.0.0.1:5000/app-1:abc",
      env: {},
      buildId: "bld-1",
    }

    await expect(runPreDeployHook(ctx, "exit 1", 60)).rejects.toThrow(HookFailedError)
  })

  it("throws when containerCreate fails", async () => {
    mock.module("../../src/projects.js", () => ({
      ensureProjectNetwork: mock(() => Promise.resolve("ploydok-proj-1")),
    }))

    const agent = makeAgent({ createFail: true })
    const ctx: HookContext = {
      db: makeDb(),
      agent,
      appId: "app-1",
      ownerId: "owner-1",
      projectId: "proj-1",
      imageRef: "127.0.0.1:5000/app-1:abc",
      env: {},
      buildId: "bld-1",
    }

    await expect(runPreDeployHook(ctx, "echo hi", 60)).rejects.toThrow("Failed to create pre_deploy hook container")
  })
})

describe("runPostDeployHook", () => {
  it("returns { ok: true } on success", async () => {
    mock.module("../../src/projects.js", () => ({
      ensureProjectNetwork: mock(() => Promise.resolve("ploydok-proj-1")),
    }))

    const agent = makeAgent({ exitCode: 0 })
    const ctx: HookContext = {
      db: makeDb(),
      agent,
      appId: "app-1",
      ownerId: "owner-1",
      projectId: "proj-1",
      imageRef: "127.0.0.1:5000/app-1:abc",
      env: {},
      buildId: "bld-1",
    }

    const result = await runPostDeployHook(ctx, "echo done", 60)
    expect(result.ok).toBe(true)
    expect(result.error).toBeUndefined()
  })

  it("returns { ok: false, error } on failure — never throws", async () => {
    mock.module("../../src/projects.js", () => ({
      ensureProjectNetwork: mock(() => Promise.resolve("ploydok-proj-1")),
    }))

    const agent = makeAgent({ exitCode: 42 })
    const ctx: HookContext = {
      db: makeDb(),
      agent,
      appId: "app-1",
      ownerId: "owner-1",
      projectId: "proj-1",
      imageRef: "127.0.0.1:5000/app-1:abc",
      env: {},
      buildId: "bld-1",
    }

    const result = await runPostDeployHook(ctx, "exit 42", 60)
    expect(result.ok).toBe(false)
    expect(result.error).toContain("42")
  })
})
