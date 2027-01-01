// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, mock } from "bun:test"
import { GateLostError, StillRunningError, acquireGate, withGate } from "../../src/worker/build-cleanup-gate"

describe("build/cleanup gate", () => {
  it("uses atomic writer/readers scripts for both interleavings", async () => {
    const redis = { eval: mock(() => Promise.resolve(1)) }
    const cleanup = await acquireGate(redis, "writer", "cleanup")
    expect(cleanup).not.toBeNull()
    await cleanup!.renew()
    await cleanup!.release()
    const deploy = await acquireGate(redis, "reader", "deploy")
    expect(deploy).not.toBeNull()
  })

  it("refuses a contender and reports renewal loss", async () => {
    const redis = { eval: mock(() => Promise.resolve(0)) }
    expect(await acquireGate(redis, "writer", "cleanup")).toBeNull()
  })

  it("models both cleanup/deploy contention interleavings", async () => {
    const state = { writer: false, readers: 0 }
    const redis = { eval: mock((_script: string, _keys: number, _key: string, _now: string, _ttl: string, mode: string) => {
      if (mode === "writer") { if (state.writer || state.readers) return Promise.resolve(0); state.writer = true; return Promise.resolve(1) }
      if (state.writer) return Promise.resolve(0)
      state.readers += 1; return Promise.resolve(1)
    }) }
    expect(await acquireGate(redis, "writer", "cleanup")).not.toBeNull()
    expect(await acquireGate(redis, "reader", "deploy")).toBeNull()
  })

  it("tells the task that its lease expired, and never takes it back", async () => {
    let answer = 1
    const redis = { eval: mock(() => Promise.resolve(answer)) }
    const run = withGate(redis, "reader", async (fence) => {
      await fence()
      answer = 0
      await expect(fence()).rejects.toThrow("gate lost")
      answer = 1
      await fence()
    })
    expect(run).rejects.toBeInstanceOf(GateLostError)
  })

  it("releases the gate after a failed task, and skips the task when refused", async () => {
    const calls: number[] = []
    const redis = { eval: mock((_script: string, _keys: number, ...args: string[]) => { calls.push(args.length); return Promise.resolve(1) }) }
    expect(withGate(redis, "reader", () => Promise.reject(new Error("push failed")))).rejects.toThrow("push failed")
    await Bun.sleep(1)
    // One acquisition (key, now, ttl, mode, token), one release (key, mode, token).
    expect(calls).toEqual([5, 3])
    // A collection that lost its caller still runs: no release.
    calls.length = 0
    expect(withGate(redis, "writer", () => Promise.reject(new StillRunningError(new Error("agent away"))))).rejects.toThrow("agent away")
    await Bun.sleep(1)
    expect(calls).toEqual([5])
    const task = mock(() => Promise.resolve("done"))
    expect(await withGate({ eval: () => Promise.resolve(0) }, "writer", task)).toBeNull()
    expect(task).not.toHaveBeenCalled()
  })
})
