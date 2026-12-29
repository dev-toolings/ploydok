// SPDX-License-Identifier: AGPL-3.0-only
//
// EventsProvider ouvre une seule EventSource vers /events et multiplexe les
// events nommés auprès des consumers via Context. Remplace les EventSource
// multiples ouvertes par useNotifications + useMonitoringEvents.
//
// Reconnexion: la spec EventSource arrête le retry natif sur réponse non-2xx
// (typiquement 401 cookie expiré). On gère donc nous-mêmes le reconnect avec
// backoff exponentiel et vérification de la session sur reconnexion.
//
// Usage:
//   <EventsProvider userId={me.id}>
//     <App />
//   </EventsProvider>
//
//   // dans un hook consumer :
//   useEventsSubscription("container.health", (data) => { ... })

import * as React from "react"
import { IN_APP_EVENT_TYPES } from "@ploydok/shared"
import { apiFetch, getAccessExpiry } from "./api"
import { apiBaseUrl } from "./api/base"
import { useBackendUnavailable } from "./backend-status"
import { connectBrowserEvents } from "./events-channel"
import { connectEvents } from "./events-connection"
import { useSseEnabled } from "./hooks/use-stream-visibility"
import type { EventsStatus } from "./events-channel"

type Listener = (data: unknown) => void
type Subscribe = (eventType: string, cb: Listener) => () => void

export type { EventsStatus } from "./events-channel"

// Include telemetry even when only a different tab is watching that panel.
const STREAM_EVENTS = [
  ...IN_APP_EVENT_TYPES,
  "host.stats",
  "provider.sync.progress",
  "database.restore.progress",
]

const SubscribeContext = React.createContext<Subscribe | null>(null)
const StatusContext = React.createContext<EventsStatus>("connecting")

export function EventsProvider({
  children,
  userId,
}: {
  children: React.ReactNode
  userId: string
}): React.JSX.Element {
  const backendUnavailable = useBackendUnavailable()
  const sseEnabled = useSseEnabled()
  const [status, setStatus] = React.useState<EventsStatus>("connecting")
  const listenersRef = React.useRef(new Map<string, Set<Listener>>())

  React.useEffect(() => {
    if (typeof window === "undefined") return
    // The previous effect closes its stream and cancels pending reconnects.
    if (backendUnavailable.active || !sseEnabled) {
      setStatus(backendUnavailable.active ? "offline" : "connecting")
      return
    }

    const abort = new AbortController()
    const { signal } = abort
    let disconnect: (() => void) | undefined
    setStatus("connecting")

    connectBrowserEvents(
      userId,
      signal,
      (message) => {
        if (message.kind === "status") {
          setStatus(message.status)
          return
        }
        for (const listener of listenersRef.current.get(message.name) ?? []) {
          try {
            listener(message.data)
          } catch {
            // One subscriber must not interrupt delivery to the others.
          }
        }
      },
      (publish) => {
        disconnect = connectEvents(
          `${apiBaseUrl()}/events`,
          async (retry) => {
            // The route guard checked the initial session. A closed stream
            // can be a rollout, so let /me confirm a 401 before refreshing.
            const expiry = getAccessExpiry()
            if (retry || (expiry !== null && expiry * 1000 <= Date.now())) {
              await apiFetch("/me")
            }
          },
          (source) => {
            for (const name of STREAM_EVENTS) {
              source.addEventListener(name, (event: Event) => {
                if (signal.aborted || source.readyState === EventSource.CLOSED)
                  return
                let data: unknown
                try {
                  data = JSON.parse((event as MessageEvent<string>).data)
                } catch {
                  return
                }
                publish({ kind: "event", name, data })
              })
            }
          },
          (status) => publish({ kind: "status", status })
        )
      }
    )

    return () => {
      abort.abort()
      disconnect?.()
    }
  }, [backendUnavailable.active, sseEnabled, userId])

  const subscribe = React.useCallback<Subscribe>((eventType, cb) => {
    let set = listenersRef.current.get(eventType)
    if (!set) {
      set = new Set<Listener>()
      listenersRef.current.set(eventType, set)
    }
    set.add(cb)

    return () => {
      const s = listenersRef.current.get(eventType)
      if (!s) return
      s.delete(cb)
      if (s.size === 0) listenersRef.current.delete(eventType)
    }
  }, [])

  return (
    <SubscribeContext.Provider value={subscribe}>
      <StatusContext.Provider value={status}>{children}</StatusContext.Provider>
    </SubscribeContext.Provider>
  )
}

function isReplayed(data: unknown): boolean {
  return (
    typeof data === "object" &&
    data !== null &&
    (data as { replay?: unknown }).replay === true
  )
}

export function useEventsSubscription<T>(
  eventType: string,
  callback: (data: T) => void,
  enabled = true,
  options: { replay?: boolean } = {}
): void {
  const acceptReplay = options.replay === true
  const subscribe = React.useContext(SubscribeContext)
  const cbRef = React.useRef(callback)
  React.useEffect(() => {
    cbRef.current = callback
  })

  React.useEffect(() => {
    if (!enabled) return
    if (!subscribe) return
    const unsub = subscribe(eventType, (data) => {
      // The server replays buffered history on every (re)connect, flagged with
      // `replay: true`. Only the notification bell wants it; data refreshes
      // and cache patches must react to live events only.
      if (!acceptReplay && isReplayed(data)) return
      cbRef.current(data as T)
    })
    return unsub
  }, [subscribe, eventType, enabled, acceptReplay])
}

export function useEventsStatus(): EventsStatus {
  return React.useContext(StatusContext)
}

/** Backward-compat boolean: true only when the stream is fully open. */
export function useEventsConnected(): boolean {
  return React.useContext(StatusContext) === "open"
}

/**
 * Imperative access to the SSE subscribe function. Lets callers arm a one-shot
 * listener (e.g. wait for the next `deploy.status_change` event for an app
 * after triggering a background restart) without React-Effect lifecycle.
 */
export function useEventsSubscribeFn(): Subscribe | null {
  return React.useContext(SubscribeContext)
}
