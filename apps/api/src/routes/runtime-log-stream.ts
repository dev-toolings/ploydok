// SPDX-License-Identifier: AGPL-3.0-only
import type { SSEStreamingApi } from "hono/streaming"
import type { LogLine } from "../agent"
import { getSharedAgent } from "../debug/singletons"
import type { LogContainer } from "../services/log-provenance"
import type { RequestLogs } from "../services/request-logs"

export function runtimeEntry(line: LogLine) {
  const entry: { t: number; line: string; stream?: "stdout" | "stderr" } = {
    t: Date.parse(line.timestamp) || Date.now(),
    line: line.line,
  }
  if (line.stream === "stdout" || line.stream === "stderr") {
    entry.stream = line.stream
  }
  return entry
}

// Room for the longest replay (1,000 lines) plus a live burst.
export const MAX_PENDING_SENDS = 2_000

interface RuntimeStream {
  appId: string
  provenance: { containers: LogContainer[]; index: number } | null
  requests: RequestLogs | null
  tail: number
}

export async function streamRuntimeLogs(
  stream: SSEStreamingApi,
  { appId, provenance, requests, tail }: RuntimeStream
) {
  const send = (entry: unknown) =>
    stream.writeSSE({ data: JSON.stringify(entry) })
  let pending = 0
  // Pushed entries cannot wait for the reader. Past the cap, dropping the
  // stream frees the queue; EventSource reconnects and replays recent lines.
  const push = (write: () => Promise<unknown>) => {
    if (stream.aborted) return
    if (pending >= MAX_PENDING_SENDS) return stream.abort()
    pending++
    void write().finally(() => pending--)
  }
  const container = provenance?.containers[provenance.index]
  if (!container && !requests) {
    await send({ type: "runtime.missing" })
    return
  }

  let iterator: AsyncIterator<LogLine> | undefined
  let unsubscribe: (() => void) | undefined
  let heartbeat: ReturnType<typeof setInterval> | undefined
  function stop() {
    clearInterval(heartbeat)
    unsubscribe?.()
    unsubscribe = undefined
    void iterator?.return?.()
    iterator = undefined
  }
  const disconnected = new Promise<void>((resolve) => {
    stream.onAbort(() => {
      stop()
      resolve()
    })
  })
  try {
    // A cold API has to read Caddy's tail first. Queue the opening frames,
    // replay and subscription in one turn, even for a slow reader.
    const history = requests ? await requests.replay(appId, tail) : []
    if (stream.aborted) return
    heartbeat = setInterval(
      () => push(() => stream.write(": ping\n\n")),
      8_000
    )
    const opened = stream.write(": connected\n\n")
    if (provenance)
      push(() => send({ type: "runtime.source", ...provenance }))
    if (requests) {
      for (const entry of history) push(() => send(entry))
      unsubscribe = requests.subscribe(appId, (entry) =>
        push(() => send(entry))
      )
    }
    await opened
    if (!container) {
      await disconnected
      return
    }
    if (stream.aborted) return
    iterator = getSharedAgent()
      .containerLogs({
        containerId: container.id,
        follow: true,
        sinceUnix: 0,
        tail,
      })
      [Symbol.asyncIterator]()
    while (!stream.aborted) {
      const next = await iterator.next()
      if (next.done || stream.aborted) break
      await send(runtimeEntry(next.value))
    }
  } finally {
    stop()
  }
}
