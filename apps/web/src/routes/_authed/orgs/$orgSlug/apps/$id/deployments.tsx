// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { useTranslation } from "react-i18next"
import {
  RiCheckboxCircleLine,
  RiCloseCircleLine,
  RiLoader4Line,
} from "@remixicon/react"
import { createFileRoute } from "@tanstack/react-router"
import { Skeleton } from "@workspace/ui/components/skeleton"
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@workspace/ui/components/tabs"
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

const SETTINGS_TABS = ["build", "triggers", "webhooks"] as const
type SettingsTab = (typeof SETTINGS_TABS)[number]
const TABS = ["history", ...SETTINGS_TABS] as const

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
        <span className="size-2 shrink-0 skeleton-surface rounded-full" />
        <span className="h-2.5 w-24 skeleton-surface rounded" />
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
  const { tab = "history" } = Route.useSearch()
  const navigate = Route.useNavigate()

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

  return (
    <div className="w-full px-4 py-6 md:px-8 md:py-8">
      <Tabs
        value={tab}
        onValueChange={(value) =>
          void navigate({
            search: value === "history" ? {} : { tab: value as SettingsTab },
          })
        }
        className="flex min-w-0 flex-col gap-4"
      >
        <TabsList
          aria-label={t("deployments.tabs.label")}
          className="max-w-full flex-nowrap justify-start overflow-x-auto overflow-y-hidden"
        >
          {TABS.map((value) => (
            <TabsTrigger key={value} value={value} className="flex-none px-2.5">
              {t(`deployments.tabs.${value}`)}
            </TabsTrigger>
          ))}
        </TabsList>

        <TabsContent value="history" className="min-w-0 space-y-4">
          {error ? (
            <p className="text-sm text-destructive" role="alert">
              {t("deployments.loadFailed", { message: error.message })}
            </p>
          ) : (
            <>
              <DeploymentLiveBanner appId={appId} />
              <DeploymentsTable
                builds={builds ?? []}
                isLoading={buildsPending}
                onSelectBuild={handleSelectBuild}
                onRollback={handleRollback}
                onCancel={handleCancel}
              />
            </>
          )}
        </TabsContent>

        {/* Both tabs hold edit forms: they stay mounted to keep a draft. */}
        <TabsContent
          value="build"
          forceMount
          className="min-w-0 data-[state=inactive]:hidden"
        >
          {app ? (
            <AppBuildRuntimeSettings app={app} />
          ) : appPending ? (
            <Skeleton className="h-64 rounded-lg" />
          ) : null}
        </TabsContent>
        <TabsContent
          value="triggers"
          forceMount
          className="min-w-0 data-[state=inactive]:hidden"
        >
          <DeploymentTriggers appId={appId} />
        </TabsContent>

        <TabsContent value="webhooks" className="min-w-0">
          <WebhooksPanel appId={appId} />
        </TabsContent>
      </Tabs>
    </div>
  )
}

export const Route = createFileRoute(
  "/_authed/orgs/$orgSlug/apps/$id/deployments"
)({
  validateSearch: (search: Record<string, unknown>): { tab?: SettingsTab } => {
    const tab = SETTINGS_TABS.find((value) => value === search.tab)
    return tab ? { tab } : {}
  },
  head: createPageHead("deployments"),
  component: AppDeploymentsTab,
})
