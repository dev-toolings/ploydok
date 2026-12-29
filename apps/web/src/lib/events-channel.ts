// SPDX-License-Identifier: AGPL-3.0-only
import { apiBaseUrl } from "./api/base"
import { hasMultiplexedApi } from "./hooks/use-stream-visibility"

import type { EventsStatus } from "./events-connection"

export type { EventsStatus } from "./events-connection"

type Update =
  | { kind: "status"; status: EventsStatus }
  | { kind: "event"; name: string; data: unknown }
export type PublishUpdate = (message: Update) => void

// Several browser windows can be visible at once. On HTTP/1 only the lock
// holder opens /events. A waiting tab takes over when that window goes away.
// The channel is local to this origin, API and signed-in user. No credentials
// or application logs are sent over it.
export function connectBrowserEvents(
  userId: string,
  signal: AbortSignal,
  receive: PublishUpdate,
  connect: (publish: PublishUpdate) => void
): void {
  if (
    hasMultiplexedApi() ||
    !userId ||
    !("locks" in navigator) ||
    typeof BroadcastChannel === "undefined"
  ) {
    connect(receive)
    return
  }

  const name = JSON.stringify(["ploydok-events", apiBaseUrl(), userId])
  let channel: BroadcastChannel
  try {
    channel = new BroadcastChannel(name)
  } catch {
    connect(receive)
    return
  }

  let owner = false
  let status: EventsStatus = "connecting"
  channel.onmessage = ({ data }: MessageEvent<Update | { kind: "join" }>) => {
    if (signal.aborted) return
    if (data.kind === "join") {
      if (owner) channel.postMessage({ kind: "status", status })
    } else if (!owner) {
      receive(data)
    }
  }
  const closed = new Promise<void>((resolve) => {
    signal.addEventListener(
      "abort",
      () => {
        channel.close()
        resolve()
      },
      { once: true }
    )
  })

  channel.postMessage({ kind: "join" })
  void navigator.locks
    .request(name, { signal }, () => {
      if (signal.aborted) return
      owner = true
      connect((message) => {
        if (signal.aborted) return
        if (message.kind === "status") status = message.status
        channel.postMessage(message)
        receive(message)
      })
      return closed
    })
    .catch(() => {
      // Some browser privacy settings disallow locks despite exposing the API.
      channel.close()
      if (!signal.aborted && !owner) connect(receive)
    })
}
