// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { useTranslation } from "react-i18next"
import {
  RiCheckboxCircleLine,
  RiCloseCircleLine,
  RiLoader4Line,
} from "@remixicon/react"
import { createFileRoute, useNavigate } from "@tanstack/react-router"
import { Separator } from "@workspace/ui/components/separator"
import { Skeleton } from "@workspace/ui/components/skeleton"
import { createPageHead } from "../../../../../../lib/page-metadata"
import { DeploymentsTable } from "../../../../../../components/apps/DeploymentsTable"
import { DeploymentTriggers } from "../../../../../../components/apps/DeploymentTriggers"
import { WebhooksPanel } from "../../../../../../components/apps/WebhooksPanel"
import { AppBuildRuntimeSettings } from "../../../../../../components/apps/AppBuildRuntimeSettings"
import { useApp, useBuilds } from "../../../../../../lib/apps"
import {
  useCancelBuild,
  useRollbackApp,
} from "../../../../../../lib/apps-mutations"
import {
  useEventsStatus,
  useEventsSubscription,
} from "../../../../../../lib/events-provider"
import i18n from "../../../../../../lib/i18n"
import { appDeploymentPath } from "../../../../../../lib/organizations"
import type { Build } from "@ploydok/shared"
import type { BuildStatusEventPayload } from "../../../../../../lib/apps"

type DeploymentLiveEventType =
  | "build.started"
  | "build.succeeded"
  | "build.failed"
  | "build.cancelled"
  | "deploy.status_change"

interface DeploymentLiveEvent {
  type: DeploymentLiveEventType
  message: string
  t: number
}

const LIVE_EVENT_KEYS: Record<DeploymentLiveEventType, string> = {
  "build.started": "deployments.buildStarted",
  "build.succeeded": "deployments.buildSucceeded",
  "build.failed": "deployments.buildFailed",
  "build.cancelled": "deployments.buildCancelled",
  "deploy.status_change": "deployments.deployUpdated",
}

function useDeploymentLiveEvent(appId: string): DeploymentLiveEvent | null {
  const [latest, setLatest] = React.useState<DeploymentLiveEvent | null>(null)

  React.useEffect(() => {
    setLatest(null)
  }, [appId])

  const handleEvent = React.useCallback(
    (type: DeploymentLiveEventType) => (payload: BuildStatusEventPayload) => {
      if (payload.appId !== appId) return
      setLatest({
        type,
        message: payload.message ?? i18n.t(`apps:${LIVE_EVENT_KEYS[type]}`),
        t: typeof payload.t === "number" ? payload.t : Date.now(),
      })
    },
    [appId]
  )

  useEventsSubscription<BuildStatusEventPayload>(
    "build.started",
    handleEvent("build.started")
  )
  useEventsSubscription<BuildStatusEventPayload>(
    "deploy.status_change",
    handleEvent("deploy.status_change")
  )
  useEventsSubscription<BuildStatusEventPayload>(
    "build.succeeded",
    handleEvent("build.succeeded")
  )
  useEventsSubscription<BuildStatusEventPayload>(
    "build.failed",
    handleEvent("build.failed")
  )
  useEventsSubscription<BuildStatusEventPayload>(
    "build.cancelled",
    handleEvent("build.cancelled")
  )

  return latest
}

function DeploymentLiveBanner({ appId }: { appId: string }): React.JSX.Element {
  const { t } = useTranslation("apps")
  const status = useEventsStatus()
  const latest = useDeploymentLiveEvent(appId)
  const isTerminal =
    latest?.type === "build.succeeded" ||
    latest?.type === "build.failed" ||
    latest?.type === "build.cancelled"
  const isError =
    latest?.type === "build.failed" || latest?.type === "build.cancelled"
  const Icon = isTerminal
    ? isError
      ? RiCloseCircleLine
      : RiCheckboxCircleLine
    : RiLoader4Line

  const dotClass =
    status === "open"
      ? "bg-emerald-500"
      : status === "offline"
        ? "bg-red-500"
        : "bg-amber-500 animate-pulse"
  const label =
    status === "open"
      ? t("deployments.liveConnected")
      : status === "offline"
        ? t("deployments.liveOffline")
        : status === "reconnecting"
          ? t("deployments.liveReconnecting")
          : t("deployments.liveConnecting")

  if (status === "connecting" && !latest) {
    return (
      <div
        className="flex items-center gap-2 rounded-lg border border-border bg-muted/20 px-3 py-2"
        aria-busy="true"
        aria-label={label}
      >
        <span className="size-2 shrink-0 rounded-full skeleton-surface" />
        <span className="h-2.5 w-24 rounded skeleton-surface" />
      </div>
    )
  }

  return (
    <div
      className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-muted/20 px-3 py-2 text-xs text-muted-foreground"
      aria-live="polite"
    >
      <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
        <span className={`size-2 rounded-full ${dotClass}`} aria-hidden />
        {label}
      </span>
      {latest ? (
        <>
          <span aria-hidden>|</span>
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <Icon
              className={[
                "size-3.5 shrink-0",
                !isTerminal ? "animate-spin" : "",
                isError ? "text-destructive" : "",
                latest.type === "build.succeeded" ? "text-emerald-500" : "",
              ].join(" ")}
              aria-hidden
            />
            <span className="truncate">{latest.message}</span>
          </span>
        </>
      ) : null}
    </div>
  )
}

function AppDeploymentsTab(): React.JSX.Element {
  const { t } = useTranslation("apps")
  const { orgSlug, id: appId } = Route.useParams()
  const navigate = useNavigate()

  const { data: builds, isPending: buildsPending, error } = useBuilds(appId)
  const { data: app, isPending: appPending } = useApp(appId)
  const rollback = useRollbackApp(appId)
  const cancelBuild = useCancelBuild(appId)

  const handleSelectBuild = React.useCallback(
    (buildId: string) => {
      void navigate({ href: appDeploymentPath(orgSlug, appId, buildId) })
    },
    [navigate, orgSlug, appId]
  )

  const handleRollback = React.useCallback(
    (build: Build) => {
      rollback.mutate({ buildId: build.id })
    },
    [rollback]
  )

  const handleCancel = React.useCallback(
    (build: Build) => {
      cancelBuild.mutate({ buildId: build.id })
    },
    [cancelBuild]
  )

  if (error) {
    return (
      <div className="w-full space-y-4 px-4 py-6 md:px-8 md:py-8">
        <p className="text-sm text-destructive" role="alert">
          {t("deployments.loadFailed", { message: error.message })}
        </p>
      </div>
    )
  }

  return (
    <div className="w-full space-y-4 px-4 py-6 md:px-8 md:py-8">
      <DeploymentLiveBanner appId={appId} />

      <DeploymentsTable
        builds={builds ?? []}
        isLoading={buildsPending}
        onSelectBuild={handleSelectBuild}
        onRollback={handleRollback}
        onCancel={handleCancel}
      />

      <Separator />

      {app ? (
        <>
          <AppBuildRuntimeSettings app={app} />

          <Separator />
        </>
      ) : appPending ? (
        <>
          <Skeleton className="h-64 rounded-lg" />

          <Separator />
        </>
      ) : null}

      <section className="flex flex-col gap-3">
        <header>
          <h2 className="text-sm font-medium">{t("deployments.triggersTitle")}</h2>
          <p className="text-xs leading-5 text-muted-foreground">
            {t("deployments.triggersHint")}
          </p>
        </header>
        <DeploymentTriggers appId={appId} />
      </section>

      <Separator />

      <section className="flex flex-col gap-3">
        <header>
          <h2 className="text-sm font-medium">{t("deployments.webhooksTitle")}</h2>
          <p className="text-xs leading-5 text-muted-foreground">
            {t("deployments.webhooksHint")}
          </p>
        </header>
        <WebhooksPanel appId={appId} />
      </section>
    </div>
  )
}

export const Route = createFileRoute(
  "/_authed/orgs/$orgSlug/apps/$id/deployments"
)({
  head: createPageHead("deployments"),
  component: AppDeploymentsTab,
})
