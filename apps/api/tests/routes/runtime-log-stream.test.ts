// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from "bun:test"
import { Hono } from "hono"
import { streamSSE } from "hono/streaming"
import type { RequestLogs } from "../../src/services/request-logs"
import { MAX_PENDING_SENDS, streamRuntimeLogs } from "../../src/routes/runtime-log-stream"

function open() {
  let listener: ((entry: unknown) => void) | undefined
  const requests = {
    replay: async () => [],
    subscribe: (_appId: string, send: typeof listener) => {
      listener = send
      return () => {
        listener = undefined
      }
    },
  } as unknown as RequestLogs
  const app = new Hono().get("/", (c) =>
    streamSSE(c, (stream) =>
      streamRuntimeLogs(stream, {
        appId: "app",
        provenance: null,
        requests,
        tail: 10,
      })
    )
  )
  return { app, current: () => listener }
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve))

it("closes the stream of a reader that never drains its queue", async () => {
  const { app, current } = open()
  const reader = (await app.request("/")).body!.getReader()
  await settle()
  for (let i = 0; i <= MAX_PENDING_SENDS; i++) current()?.({ line: i })
  expect(current()).toBeUndefined()
  let frames = 0
  while (!(await reader.read()).done) frames++
  expect(frames).toBeLessThan(MAX_PENDING_SENDS)
})

it("keeps an active reader connected beyond the cap in total", async () => {
  const { app, current } = open()
  const reader = (await app.request("/")).body!.getReader()
  await reader.read()
  for (let i = 0; i < MAX_PENDING_SENDS + 100; i++) {
    current()!({ line: i })
    expect((await reader.read()).done).toBeFalse()
  }
  await reader.cancel()
  expect(current()).toBeUndefined()
})
