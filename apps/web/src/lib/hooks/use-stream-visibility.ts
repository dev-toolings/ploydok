// SPDX-License-Identifier: AGPL-3.0-only
import { useSyncExternalStore } from "react"
import { apiBaseUrl } from "../api/base"

function subscribeVisibility(onChange: () => void): () => void {
  document.addEventListener("visibilitychange", onChange)
  return () => document.removeEventListener("visibilitychange", onChange)
}

function pageIsVisible(): boolean {
  return document.visibilityState === "visible"
}

function hiddenOnServer(): boolean {
  return false
}

export function usePageVisible(): boolean {
  return useSyncExternalStore(subscribeVisibility, pageIsVisible, hiddenOnServer)
}

// Each HTTP/1 EventSource holds one of the browser's six connections across
// all tabs. Only assume multiplexing for an API on the same HTTP/2 or HTTP/3
// origin as the document. An unknown transport must leave room for navigation.
export function hasMultiplexedApi(): boolean {
  const navigation = performance.getEntriesByType("navigation").at(0) as
    | PerformanceNavigationTiming
    | undefined
  const protocol = navigation?.nextHopProtocol
  if (protocol !== "h2" && protocol !== "h3") return false
  return new URL(apiBaseUrl(), location.href).origin === location.origin
}

function canStream(): boolean {
  return pageIsVisible() || hasMultiplexedApi()
}

export function useSseEnabled(): boolean {
  return useSyncExternalStore(subscribeVisibility, canStream, hiddenOnServer)
}
