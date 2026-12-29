// SPDX-License-Identifier: AGPL-3.0-only

export type EventsStatus = "connecting" | "open" | "reconnecting" | "offline"

/** Keep the current stream live until the replacement has authenticated. */
export function connectEvents(
  url: string,
  refresh: (retry: boolean) => Promise<unknown>,
  activate: (source: EventSource) => void,
  setStatus: (status: EventsStatus) => void
) {
  let active: EventSource | null = null
  let pending: EventSource | null = null
  let refreshing = false
  const lifecycle = new AbortController()
  let attempts = 0
  let retry: ReturnType<typeof setTimeout> | undefined

  function reconnect() {
    if (retry !== undefined) return
    const delay = Math.min(1_000 * 2 ** attempts++, 30_000)
    retry = setTimeout(() => {
      retry = undefined
      void open()
    }, delay)
  }

  async function open() {
    if (pending || refreshing) return
    refreshing = true
    // Native EventSource does not go through apiFetch's 401 refresh path.
    await refresh(attempts > 0).catch(() => undefined)
    refreshing = false
    if (lifecycle.signal.aborted) return
    const source = new EventSource(url, { withCredentials: true })
    pending = source

    source.onopen = () => {
      if (lifecycle.signal.aborted || (pending !== source && active !== source))
        return
      if (source === pending) {
        const previous = active
        pending = null
        active = source
        activate(source)
        previous?.close()
      }
      attempts = 0
      setStatus("open")
    }

    source.addEventListener("stream.handoff", () => {
      if (active === source && !lifecycle.signal.aborted && retry === undefined)
        void open()
    })

    source.onerror = () => {
      if (lifecycle.signal.aborted || (pending !== source && active !== source))
        return
      if (active === source && (pending || refreshing || retry !== undefined)) {
        // The retiring stream must not start a competing native reconnect.
        source.close()
        active = null
      } else if (source.readyState === EventSource.CLOSED) {
        if (source === active) active = null
        if (source === pending) pending = null
        reconnect()
      }
      // On a transient error the browser retries and calls onopen again.
      if (active?.readyState !== EventSource.OPEN) setStatus("reconnecting")
    }
  }

  setStatus("connecting")
  void open()
  return () => {
    lifecycle.abort()
    clearTimeout(retry)
    pending?.close()
    active?.close()
  }
}
