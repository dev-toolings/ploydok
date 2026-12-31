// SPDX-License-Identifier: AGPL-3.0-only
import { useEffect, useReducer, useRef, useState } from "react"
import { IN_APP_EVENT_TYPES, isInboxEvent } from "@ploydok/shared"
import { useRouteContext } from "@tanstack/react-router"
import { apiBaseUrl } from "./api/base"
import { apiFetch } from "./api"
import i18n from "./i18n"
import { useEventsConnected, useEventsSubscribeFn } from "./events-provider"
import type { InAppEventType } from "@ploydok/shared"

export type NotificationType = InAppEventType

export interface NotificationEvent {
  id: string
  type: NotificationType
  appId?: string
  buildId?: string
  message: string
  t: number
  data?: Record<string, unknown>
}

// ---------------------------------------------------------------------------
// State + reducer
// ---------------------------------------------------------------------------

export interface NotificationsState {
  items: Array<NotificationEvent>
  /** Number of items strictly newer than `lastReadAt`. */
  unreadCount: number
  /** Server-persisted cursor — events with t <= lastReadAt are pre-read. */
  lastReadAt: number
  /** True once the cursor has been hydrated from the API at least once. */
  hydrated: boolean
  connected: boolean
}

const MAX_ITEMS = 20

export interface NotificationHistoryPage {
  items: Array<NotificationEvent>
  /** Cursor of the next older page, null on the last one. */
  nextBefore: string | null
}

/** The inbox keeps outcomes. "all" adds every step, for the history only. */
export type NotificationScope = "all" | "inbox"

/** The one definition of unread. The cursor is unknown until hydrated. */
export function isUnread(
  item: NotificationEvent,
  state: Pick<NotificationsState, "hydrated" | "lastReadAt">
): boolean {
  return state.hydrated && item.t > state.lastReadAt && isInboxEvent(item)
}

export function fetchNotificationHistory(
  limit: number,
  before: string | null,
  scope: NotificationScope
): Promise<NotificationHistoryPage> {
  const query = new URLSearchParams({ limit: String(limit), scope })
  if (before) query.set("before", before)
  return apiFetch<NotificationHistoryPage>(`/events/history?${query}`)
}

/**
 * Title and optional detail of a notification. Events that also go to the
 * notification channels carry `data.name` and are worded here, in the active
 * locale; the others keep the text the API wrote.
 */
export function describeNotification(item: NotificationEvent): {
  title: string
  detail?: string
} {
  if (item.type.startsWith("system.")) {
    const key = `settings:notifications.platform.${item.type.slice("system.".length)}`
    const { freedBytes, ...values } = item.data ?? {}
    const freed = new Intl.NumberFormat(i18n.language, {
      style: "unit",
      unit: "gigabyte",
      maximumFractionDigits: 1,
    }).format(Number(freedBytes ?? 0) / 1024 ** 3)
    return {
      title: i18n.t(`${key}.title`, { ...values, freed }),
      detail: i18n.t(`${key}.detail`, { ...values, freed }),
    }
  }
  const name = item.data?.name
  const labelKey = `settings:notifications.events.${item.type}`
  if (typeof name !== "string" || !i18n.exists(labelKey)) {
    return { title: item.message }
  }
  const detail = item.data?.detail
  return {
    title: i18n.t("settings:notifications.inApp.withName", {
      label: i18n.t(labelKey),
      name,
    }),
    ...(typeof detail === "string" ? { detail } : {}),
  }
}

type Action =
  | { type: "connect" }
  | { type: "disconnect" }
  | { type: "push"; payload: NotificationEvent }
  | { type: "seed"; items: Array<NotificationEvent> }
  | { type: "hydrate"; lastReadAt: number }
  | { type: "markAllRead"; at: number }
  | { type: "markAllReadRollback"; lastReadAt: number }

const initialState: NotificationsState = {
  items: [],
  unreadCount: 0,
  lastReadAt: 0,
  hydrated: false,
  connected: false,
}

export function notificationsReducer(
  state: NotificationsState,
  action: Action
): NotificationsState {
  switch (action.type) {
    case "connect":
      return { ...state, connected: true }

    case "disconnect":
      return { ...state, connected: false }

    case "hydrate":
    case "markAllRead":
    case "markAllReadRollback": {
      const cursor = action.type === "markAllRead" ? action.at : action.lastReadAt
      const lastReadAt =
        action.type === "markAllReadRollback"
          ? cursor
          : Math.max(state.lastReadAt, cursor)
      return {
        ...state,
        lastReadAt,
        unreadCount: state.items.filter((it) => it.t > lastReadAt).length,
        hydrated: state.hydrated || action.type === "hydrate",
      }
    }

    case "push": {
      // host.stats is a 2s telemetry frame. It shares the user channel with
      // notifications but must not enter the bell or bump the unread count.
      if ((action.payload.type as string) === "host.stats") return state
      // Dedup by event id — SSE replay on reconnect can re-deliver the same
      // event, and a future at-least-once bus would too.
      if (state.items.some((it) => it.id === action.payload.id)) return state
      const items = [action.payload, ...state.items].slice(0, MAX_ITEMS)
      const fresh = action.payload.t > state.lastReadAt
      return {
        ...state,
        items,
        unreadCount: fresh ? state.unreadCount + 1 : state.unreadCount,
      }
    }

    case "seed": {
      // Stored history, read or not. Live events may have landed first.
      const known = new Set(state.items.map((it) => it.id))
      const items = [
        ...state.items,
        ...action.items.filter((it) => !known.has(it.id)),
      ]
        .sort((a, b) => b.t - a.t)
        .slice(0, MAX_ITEMS)
      return {
        ...state,
        items,
        unreadCount: items.filter((it) => it.t > state.lastReadAt).length,
      }
    }

    default:
      return state
  }
}

// ---------------------------------------------------------------------------
// Hook — s'abonne au stream /events partagé via EventsProvider.
// Persiste le curseur "lu jusqu'à" côté serveur (POST /events/mark-read) pour
// que le compteur ne se ré-incrémente pas après refresh.
// ---------------------------------------------------------------------------

/** The inbox, shared by the bell, the dashboard card and the page. */
export function useNotifications(): {
  state: NotificationsState
  markAllRead: () => void
  markReadFailed: boolean
  historyLoading: boolean
  historyFailed: boolean
} {
  const [state, dispatch] = useReducer(notificationsReducer, initialState)
  const [markReadFailed, setMarkReadFailed] = useState(false)
  const [historyLoading, setHistoryLoading] = useState(true)
  const [historyFailed, setHistoryFailed] = useState(false)
  const connected = useEventsConnected()
  // The parent EventsProvider is keyed by this same account.
  const { me } = useRouteContext({ from: "/_authed" })
  const channel = useRef<BroadcastChannel | null>(null)
  const confirmed = useRef(0)
  const pending = useRef(new Set<number>())

  useEffect(() => {
    if (!me.id || typeof BroadcastChannel === "undefined") return
    const name = JSON.stringify(["ploydok-notifications-read", apiBaseUrl(), me.id])
    let peer: BroadcastChannel
    try {
      peer = new BroadcastChannel(name)
    } catch {
      return
    }
    channel.current = peer
    peer.onmessage = ({ data }: MessageEvent<unknown>) => {
      if (typeof data !== "number" || !Number.isSafeInteger(data)) return
      confirmed.current = Math.max(confirmed.current, data)
      dispatch({ type: "hydrate", lastReadAt: confirmed.current })
    }
    return () => {
      channel.current = null
      peer.close()
    }
  }, [me.id])

  // Reflect provider connection status into the notifications state.
  useEffect(() => {
    dispatch({ type: connected ? "connect" : "disconnect" })
  }, [connected])

  // Hydrate the read cursor from the server on mount. Without this, every
  // refresh resets unreadCount to 0 then the SSE replay re-bumps it.
  // Retry once after 2 s on failure: a transient 401 during token refresh or
  // a cold-start network blip would otherwise strand the cursor at 0 and
  // leave the badge inflated until the user clicks "mark all read".
  useEffect(() => {
    let cancelled = false
    let retryTimer: ReturnType<typeof setTimeout> | null = null

    const run = async (attempt: number): Promise<void> => {
      try {
        const res = await apiFetch<{ lastReadAt: string | null }>(
          "/events/read-state"
        )
        if (cancelled) return
        const ms = res.lastReadAt ? new Date(res.lastReadAt).getTime() : 0
        confirmed.current = Math.max(confirmed.current, ms)
        dispatch({ type: "hydrate", lastReadAt: confirmed.current })
      } catch (err) {
        if (cancelled) return
        if (attempt === 0) {
          retryTimer = setTimeout(() => {
            if (!cancelled) void run(1)
          }, 2000)
          return
        }
        console.warn("notifications: failed to hydrate read cursor", err)
      }
    }

    void run(0)
    return () => {
      cancelled = true
      if (retryTimer) clearTimeout(retryTimer)
    }
  }, [])

  // Seed the list from the stored history so read events and events older
  // than the API process stay visible. The live stream still works without it.
  useEffect(() => {
    let cancelled = false
    fetchNotificationHistory(MAX_ITEMS, null, "inbox")
      .then((page) => {
        if (!cancelled) dispatch({ type: "seed", items: page.items })
      })
      .catch((err: unknown) => {
        console.warn("notifications: failed to load history", err)
        if (!cancelled) setHistoryFailed(true)
      })
      .finally(() => {
        if (!cancelled) setHistoryLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [])

  // host.stats and provider.sync.progress share the stream but are telemetry:
  // they are not in IN_APP_EVENT_TYPES, and the reducer drops host.stats too.
  // The bell is the one consumer that wants the replayed history.
  const subscribe = useEventsSubscribeFn()
  useEffect(() => {
    if (!subscribe) return
    const unsubscribers = IN_APP_EVENT_TYPES.map((type) =>
      subscribe(type, (data) => {
        const event = data as NotificationEvent
        if (isInboxEvent(event)) dispatch({ type: "push", payload: event })
      })
    )
    return () => {
      for (const unsubscribe of unsubscribers) unsubscribe()
    }
  }, [subscribe])

  const markAllRead = () => {
    if (state.unreadCount === 0) return
    setMarkReadFailed(false)
    const at = Date.now()
    pending.current.add(at)
    dispatch({ type: "markAllRead", at })
    // apiFetch already JSON-stringifies the body — pass the object directly,
    // not a pre-encoded string (double-encoding made the server fall back to
    // an empty body and the cursor was never persisted).
    void apiFetch("/events/mark-read", {
      method: "POST",
      body: { at: new Date(at).toISOString() },
    }).then(
      () => {
        pending.current.delete(at)
        confirmed.current = Math.max(confirmed.current, at)
        channel.current?.postMessage(at)
      },
      (err: unknown) => {
        console.warn("notifications: failed to persist read cursor", err)
        pending.current.delete(at)
        // Keep reads confirmed in another tab and concurrent optimistic reads.
        dispatch({
          type: "markAllReadRollback",
          lastReadAt: Math.max(confirmed.current, ...pending.current),
        })
        setMarkReadFailed(true)
      }
    )
  }
  return { state, markAllRead, markReadFailed, historyLoading, historyFailed }
}
