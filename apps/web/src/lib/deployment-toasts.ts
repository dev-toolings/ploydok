// SPDX-License-Identifier: AGPL-3.0-only
//
// useDeploymentToasts — surface un toast sonner à chaque fin de build.
// Monté une seule fois dans _authed.tsx pour éviter les doublons.
//
// Anti-replay : le ring-buffer serveur rejoue jusqu'à 20 events au reconnect
// SSE. Sans garde, tous les builds terminés passés déclencheraient un toast
// au mount. `mountedAt` filtre ces events : on n'affiche que ce qui est
// arrivé APRÈS le montage du hook.

import * as React from "react"
import { toast } from "sonner"
import { useQueryClient } from "@tanstack/react-query"
import { useEventsSubscription } from "./events-provider"
import { invalidateGetCache } from "./api"
import i18n from "./i18n"
import { toastDeleteOutcome } from "./delete-outcome"
import {
  markAppDeletingInListCaches,
  markAppStoppedInListCaches,
  removeAppFromListCaches,
} from "./apps-mutations"
import type { NotificationEvent } from "./notifications"

// The server writes these three messages in French, whatever the user's
// language. They carry nothing beyond the event type, so the catalog says it.
// A failure keeps the server text: it holds the cause.
const SERVER_DEFAULTS: Record<string, string> = {
  "Build démarré": "apps:deployments.buildStarted",
  "Build réussi": "apps:deployments.buildSucceeded",
  "Build annulé": "apps:deployments.buildCancelled",
}

function buildMessage(evt: NotificationEvent): string {
  const key = SERVER_DEFAULTS[evt.message]
  return key ? i18n.t(key) : evt.message
}

function toastIdForBuild(evt: NotificationEvent): string | undefined {
  return evt.buildId ? `deploy:${evt.buildId}` : undefined
}

export function useDeploymentToasts(): void {
  const mountedAt = React.useRef(Date.now())
  const qc = useQueryClient()

  const onStarted = React.useCallback((evt: NotificationEvent) => {
    if (evt.t < mountedAt.current) return
    if (!evt.buildId) return
    toast.loading(buildMessage(evt), { id: toastIdForBuild(evt) })
  }, [])

  const onDeployStatusChange = React.useCallback((evt: NotificationEvent) => {
    if (evt.t < mountedAt.current) return
    if (!evt.buildId) return
    toast.loading(evt.message, { id: toastIdForBuild(evt) })
  }, [])

  const onSucceeded = React.useCallback((evt: NotificationEvent) => {
    if (evt.t < mountedAt.current) return
    toast.success(buildMessage(evt), { id: toastIdForBuild(evt) })
  }, [])

  const onFailed = React.useCallback((evt: NotificationEvent) => {
    if (evt.t < mountedAt.current) return
    toast.error(evt.message, { id: toastIdForBuild(evt) })
  }, [])

  const onCancelled = React.useCallback((evt: NotificationEvent) => {
    if (evt.t < mountedAt.current) return
    toast.error(buildMessage(evt), { id: toastIdForBuild(evt) })
  }, [])

  // App delete cascade is async: DELETE /apps/:id returns 202 and the worker
  // emits app.deleted / app.delete.failed once Docker + registry + Caddy + DB
  // row are wiped. The pending state lives in the header indicator
  // (AppActivityIndicator); only the outcome gets a toast. Caches are busted
  // here, mounted once at the _authed layout, so the user can navigate away
  // from the detail page before completion.
  const onAppDeleteQueued = React.useCallback((evt: NotificationEvent) => {
    if (evt.t < mountedAt.current) return
    if (!evt.appId) return
    markAppDeletingInListCaches(qc, evt.appId)
  }, [qc])

  const onAppDeleted = React.useCallback(
    (evt: NotificationEvent) => {
      if (evt.t < mountedAt.current) return
      if (!evt.appId) return
      invalidateGetCache()
      removeAppFromListCaches(qc, evt.appId)
      qc.removeQueries({ queryKey: ["apps", evt.appId] })
      void qc.invalidateQueries({ queryKey: ["apps"] })
      toastDeleteOutcome(evt, toast)
    },
    [qc]
  )

  const onAppDeleteFailed = React.useCallback(
    (evt: NotificationEvent) => {
      if (evt.t < mountedAt.current) return
      if (!evt.appId) return
      invalidateGetCache()
      void qc.invalidateQueries({ queryKey: ["apps"] })
      toastDeleteOutcome(evt, toast)
    },
    [qc]
  )


  const onAppStopped = React.useCallback(
    (evt: NotificationEvent) => {
      if (evt.t < mountedAt.current) return
      if (!evt.appId) return
      invalidateGetCache()
      markAppStoppedInListCaches(qc, evt.appId)
      void qc.invalidateQueries({ queryKey: ["apps", evt.appId] })
      void qc.invalidateQueries({ queryKey: ["apps"] })
      toast.success(evt.message, { id: `stop-app:${evt.appId}` })
    },
    [qc]
  )

  const onAppStopFailed = React.useCallback(
    (evt: NotificationEvent) => {
      if (evt.t < mountedAt.current) return
      if (!evt.appId) return
      invalidateGetCache()
      void qc.invalidateQueries({ queryKey: ["apps", evt.appId] })
      void qc.invalidateQueries({ queryKey: ["apps"] })
      toast.error(evt.message, { id: `stop-app:${evt.appId}` })
    },
    [qc]
  )

  useEventsSubscription<NotificationEvent>("build.started", onStarted)
  useEventsSubscription<NotificationEvent>(
    "deploy.status_change",
    onDeployStatusChange
  )
  useEventsSubscription<NotificationEvent>("build.succeeded", onSucceeded)
  useEventsSubscription<NotificationEvent>("build.failed", onFailed)
  useEventsSubscription<NotificationEvent>("build.cancelled", onCancelled)
  useEventsSubscription<NotificationEvent>("app.delete.queued", onAppDeleteQueued)
  useEventsSubscription<NotificationEvent>("app.deleted", onAppDeleted)
  useEventsSubscription<NotificationEvent>(
    "app.delete.failed",
    onAppDeleteFailed
  )
  useEventsSubscription<NotificationEvent>("app.stopped", onAppStopped)
  useEventsSubscription<NotificationEvent>("app.stop.failed", onAppStopFailed)
}
