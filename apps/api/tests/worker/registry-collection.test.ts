// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it, mock } from "bun:test"
import { status, type ServiceError } from "@grpc/grpc-js"
import { AgentError } from "../../src/agent/errors"

let answer: () => Promise<unknown>
mock.module("../../src/debug/singletons", () => ({
  getSharedAgent: () => ({ registryGarbageCollect: () => answer() }),
}))
const { runtimeGarbageCollect } = await import("../../src/worker/registry")
const { StillRunningError } = await import("../../src/worker/build-cleanup-gate")

const failWith = (code: number) => {
  answer = () =>
    Promise.reject(new AgentError({ code, details: "", message: "refused" } as ServiceError))
}

it("reports what the agent freed, and an unknown size as unknown", async () => {
  answer = async () => ({ output: "done", freedBytes: 10 })
  expect(await runtimeGarbageCollect()).toMatchObject({ status: "succeeded", freedBytes: 10 })
  answer = async () => ({ output: "done", freedBytes: undefined })
  expect(await runtimeGarbageCollect()).toMatchObject({ freedBytes: null })
})

it("leaves the layers for later while an upgrade publishes its images", async () => {
  failWith(status.ABORTED)
  expect(await runtimeGarbageCollect()).toMatchObject({ status: "skipped" })
})

it("tells a failed collection from one that may still run", async () => {
  failWith(status.INTERNAL)
  await expect(runtimeGarbageCollect()).rejects.toBeInstanceOf(AgentError)
  for (const code of [status.UNAVAILABLE, status.DEADLINE_EXCEEDED]) {
    failWith(code)
    await expect(runtimeGarbageCollect()).rejects.toBeInstanceOf(StillRunningError)
  }
})
