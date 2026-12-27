// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Tests for the React-free timing core in use-pending-action.ts.
 */
import { describe, expect, it, mock } from "bun:test"
import { runPendingAction } from "../../../lib/hooks/use-pending-action"

describe("runPendingAction", () => {
  it("floors a fast action to minVisibleMs", async () => {
    const start = Date.now()
    const result = await runPendingAction(() => Promise.resolve("ok"), {
      minVisibleMs: 60,
    })

    expect(result).toBe("ok")
    expect(Date.now() - start).toBeGreaterThanOrEqual(55)
  })

  it("adds nothing when the action is already slower than the floor", async () => {
    let finish!: (value: string) => void
    const action = new Promise<string>((resolve) => {
      finish = resolve
    })
    const pending = runPendingAction(() => action, { minVisibleMs: 20 })
    // Let the floor elapse while the action is still pending. Once it
    // finishes, its result must beat the next timer, even on a busy runner.
    await new Promise((resolve) => setTimeout(resolve, 40))
    finish("ok")
    const nextTimer = new Promise((resolve) => setTimeout(resolve, 0))
    expect(await Promise.race([pending, nextTimer])).toBe("ok")
  })

  it("rejects immediately on error, without waiting out the floor", async () => {
    const start = Date.now()
    await expect(
      runPendingAction(() => Promise.reject(new Error("boom")), {
        minVisibleMs: 2_000,
      })
    ).rejects.toThrow("boom")

    expect(Date.now() - start).toBeLessThan(500)
  })

  it("reports to onError and still rethrows", async () => {
    const onError = mock(() => {})
    await expect(
      runPendingAction(() => Promise.reject(new Error("nope")), {
        minVisibleMs: 10,
        onError,
      })
    ).rejects.toThrow("nope")

    expect(onError).toHaveBeenCalledTimes(1)
  })

  it("passes the resolved value through untouched", async () => {
    const value = { id: 42 }
    const result = await runPendingAction(() => Promise.resolve(value), {
      minVisibleMs: 1,
    })

    expect(result).toBe(value)
  })
})
