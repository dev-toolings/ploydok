// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from "bun:test"
import { Hono } from "hono"
import { streamSSE } from "hono/streaming"
import { drainHttp, streamEvents } from "../src/event-stream"
import { eventBus } from "../src/worker/event-bus"

const channel = "user:stream-test"
function router(signal?: AbortSignal) {
  const app = new Hono()
  app.get("/events", (c) =>
    streamSSE(c, (stream) => streamEvents(stream, channel, 1, signal))
  )
  return app
}

async function through(
  reader: Pick<ReadableStreamDefaultReader<Uint8Array>, "read">,
  end: string
) {
  let text = ""
  while (!text.includes(end)) {
    const chunk = await reader.read()
    if (chunk.done) throw Error("unexpected end of stream")
    text += new TextDecoder().decode(chunk.value)
  }
  return text
}

test("replay and live delivery have no gap, and a client can leave during handoff", async () => {
  const controller = new AbortController()
  const publish = (t: number) =>
    eventBus.publish(channel, {
      id: String(t),
      type: "build.started",
      message: "test",
      t,
    })
  publish(1)
  publish(2)
  const response = await router(controller.signal).request("/events")
  const reader = response.body!.getReader()
  try {
    publish(3)
    controller.abort()
    const frames = await through(reader, "retry: 250")
    expect(frames).toContain(": connected")
    expect(frames.match(/^id: .+$/gm)).toEqual(["id: 2", "id: 3"])
    expect(frames.match(/"replay":true/g)).toHaveLength(1)
    expect(frames).toContain("event: stream.handoff")
    publish(4)
    expect(await through(reader, "id: 4")).toContain("build.started")
  } finally {
    await reader.cancel()
    eventBus.evict(channel)
  }
  expect(eventBus.subscriberCount).toBe(0)
})

test("HTTP shutdown sends a complete chunked response to legacy clients", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: router().fetch,
    idleTimeout: 0,
  })
  try {
    const response = await fetch(new URL("/events", server.url))
    expect(response.headers.get("content-type")).toContain("text/event-stream")
    const reader = response.body!.getReader()
    await through(reader, ": connected")
    const stopped = drainHttp(server)
    expect(await through(reader, "retry: 250")).toContain(
      "event: stream.handoff"
    )
    expect((await reader.read()).done).toBe(true)
    await stopped
    expect(eventBus.subscriberCount).toBe(0)
  } finally {
    await server.stop(true)
  }
}, 10_000)
