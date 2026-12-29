// SPDX-License-Identifier: AGPL-3.0-only
// BuildActivityIndicator tracks progress. NotificationBell keeps the history.
// Only a new build failure needs to interrupt someone working on another page.

import * as React from "react"
import { toast } from "sonner"
import { useQueryClient } from "@tanstack/react-query"
import { useEventsSubscription } from "./events-provider"
import { invalidateGetCache } from "./api"
import { toastDeleteOutcome } from "./delete-outcome"
import {
  markAppDeletingInListCaches,
  markAppStoppedInListCaches,
  removeAppFromListCaches,
} from "./apps-mutations"
import type { NotificationEvent } from "./notifications"

export function useDeploymentToasts(): void {
  const mountedAt = React.useRef(Date.now())
  const qc = useQueryClient()

  const onFailed = React.useCallback((evt: NotificationEvent) => {
    if (evt.t < mountedAt.current) return
    toast.error(evt.message, { id: `deploy:${evt.buildId ?? evt.id}` })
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

  useEventsSubscription<NotificationEvent>("build.failed", onFailed)
  useEventsSubscription<NotificationEvent>("app.delete.queued", onAppDeleteQueued)
  useEventsSubscription<NotificationEvent>("app.deleted", onAppDeleted)
  useEventsSubscription<NotificationEvent>(
    "app.delete.failed",
    onAppDeleteFailed
  )
  useEventsSubscription<NotificationEvent>("app.stopped", onAppStopped)
  useEventsSubscription<NotificationEvent>("app.stop.failed", onAppStopFailed)
}
