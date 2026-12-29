// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"

export interface BackendUnavailableState {
  active: boolean
}

type Listener = () => void

// Localize at render time. Never retain request-specific error text in global state.
const idle: BackendUnavailableState = { active: false }
let state: BackendUnavailableState = idle

const listeners = new Set<Listener>()

function emit(): void {
  for (const listener of listeners) listener()
}

export function getBackendUnavailableState(): BackendUnavailableState {
  return state
}

export function setBackendUnavailable(): void {
  if (typeof window === "undefined" || state.active) return
  state = { active: true }
  emit()
}

export function clearBackendUnavailable(): void {
  if (!state.active) return
  state = idle
  emit()
}

export function subscribeBackendUnavailable(listener: Listener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useBackendUnavailable(): BackendUnavailableState {
  return React.useSyncExternalStore(
    subscribeBackendUnavailable,
    getBackendUnavailableState,
    getBackendUnavailableState,
  )
}
