// SPDX-License-Identifier: AGPL-3.0-only
import type { SSEStreamingApi } from "hono/streaming"
import { eventBus, type NotificationEvent } from "./worker/event-bus"

// Keep the heartbeat below the idle timeout of intermediate proxies.
const HEARTBEAT_MS = 8_000
const HANDOFF_MS = 4_000
const draining = new AbortController()

/** Stop accepting requests before asking browsers to find the next task. */
export async function drainHttp(server: {
  stop(force?: boolean): Promise<void>
}) {
  const stopped = server.stop(false)
  draining.abort()
  // Leave time before Swarm's 10 s SIGKILL for unrelated long-lived sockets.
  const deadline = setTimeout(() => void server.stop(true), 8_000)
  try {
    await stopped
  } finally {
    clearTimeout(deadline)
  }
}

export async function streamEvents(
  stream: SSEStreamingApi,
  channel: string,
  cursorMs: number,
  signal = draining.signal
) {
  const send = (event: NotificationEvent, replay = false) =>
    stream.writeSSE({
      data: JSON.stringify(replay ? { ...event, replay: true } : event),
      event: event.type,
      id: event.id,
    })

  // Enqueue history and subscribe in one turn. Awaiting a write in between
  // would drop live events published while a slow client reads the replay.
  void stream.write(": connected\nretry: 3000\n\n")
  for (const event of eventBus.replay(channel, 20)) {
    if (event.t > cursorMs) void send(event, true)
  }
  const unsubscribe = eventBus.subscribe(channel, (event) => void send(event))
  const heartbeat = setInterval(() => {
    void stream.writeSSE({ event: "ping", data: String(Date.now()) })
  }, HEARTBEAT_MS)

  let deadline: ReturnType<typeof setTimeout> | undefined
  try {
    await new Promise<void>((resolve) => {
      function handoff() {
        // A new dashboard opens the next stream before closing this one.
        // Older EventSource clients get a clean EOF and a short native retry.
        void stream.writeSSE({
          event: "stream.handoff",
          data: "{}",
          retry: 250,
        })
        deadline = setTimeout(resolve, HANDOFF_MS)
      }
      stream.onAbort(resolve)
      if (signal.aborted) handoff()
      else signal.addEventListener("abort", handoff, { once: true })
      stream.onAbort(() => signal.removeEventListener("abort", handoff))
    })
  } finally {
    clearTimeout(deadline)
    clearInterval(heartbeat)
    unsubscribe()
  }
}
