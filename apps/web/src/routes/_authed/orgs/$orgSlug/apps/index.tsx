// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { Link, createFileRoute } from "@tanstack/react-router"
import { useTranslation } from "react-i18next"
import { Button } from "@workspace/ui/components/button"
import { Skeleton } from "@workspace/ui/components/skeleton"
import {
  NewResourceMenu,
  ProjectActions,
} from "../../../../../components/apps/ProjectActions"
import { ResourceTree } from "../../../../../components/apps/ResourceTree"
import {
  applicationProjectsQuery,
  useApplicationProjects,
} from "../../../../../lib/application-projects"
import { getQueryClient } from "../../../../../lib/query-client"
import { useDatabases } from "../../../../../lib/databases"
import { useServices } from "../../../../../lib/services"
import { createPageHead } from "../../../../../lib/page-metadata"
import {
  ShellPage,
  ShellPanel,
} from "../../../../../components/layout/AppShell"
import { useApps } from "../../../../../lib/apps"
import { useGitHubAppConfig } from "../../../../../lib/github"
import { useMonitoring } from "../../../../../lib/monitoring"
import { useCurrentOrganization } from "../../../../../lib/organizations"
import type { ProjectDialog } from "../../../../../components/apps/ProjectActions"

function AppsPage(): React.JSX.Element {
  const org = useCurrentOrganization()
  return org ? (
    <Inventory key={org.id} organizationId={org.id} orgSlug={org.slug} />
  ) : (
    <AppsTreeSkeleton />
  )
}

function Inventory({
  organizationId,
  orgSlug,
}: {
  organizationId: string
  orgSlug: string
}) {
  const { t } = useTranslation("apps")
  const [dialog, setDialog] = React.useState<ProjectDialog | null>(null)
  const [selected, setSelected] = React.useState<Set<string>>(new Set())
  const projects = useApplicationProjects(organizationId)
  const apps = useApps(organizationId)
  const databases = useDatabases(organizationId)
  const canManage = projects.data?.canManage === true
  const services = useServices(organizationId, canManage)
  const { data: monitoring, isLoading: healthLoading } = useMonitoring({
    enabled: !!apps.data?.length,
  })
  const queries = [projects, apps, databases, ...(canManage ? [services] : [])]
  // The dashboard already knows the apps. Show them in their real projects
  // without waiting for databases or the owner-only service query.
  const loadingExtras = databases.isLoading || (canManage && services.isLoading)
  const loading =
    projects.isLoading ||
    apps.isLoading ||
    (loadingExtras && !apps.data?.length)
  const failed = queries.filter((query) => query.isError)
  const empty =
    !loading &&
    !failed.length &&
    !apps.data?.length &&
    !databases.data?.length &&
    !(canManage && services.data?.length) &&
    !projects.data?.projects.length
  const { data: appConfig, isLoading: appConfigLoading } = useGitHubAppConfig({
    enabled: empty && canManage,
  })

  return (
    <ShellPage
      title={t("list.title")}
      description={t("list.description")}
      actions={
        canManage && <NewResourceMenu orgSlug={orgSlug} onOpen={setDialog} />
      }
    >
      <ShellPanel>
        {failed.length > 0 && (
          <div
            className="mb-3 flex items-center justify-between gap-2 text-sm text-destructive"
            role="alert"
          >
            {t("list.loadFailed", { message: failed[0]?.error?.message })}
            <Button
              size="sm"
              variant="outline"
              loading={failed.some((q) => q.isFetching)}
              onClick={() => {
                for (const q of failed) void q.refetch()
              }}
            >
              {t("common:retry")}
            </Button>
          </div>
        )}
        {loading || appConfigLoading ? (
          <AppsTreeSkeleton />
        ) : empty && canManage ? (
          <EmptyState
            isGitHubConnected={appConfig?.configured ?? false}
            onCreateApp={() => setDialog({ kind: "app" })}
          />
        ) : projects.data ? (
          <ResourceTree
            orgSlug={orgSlug}
            inventory={projects.data}
            loadingExtras={loadingExtras}
            healthLoading={healthLoading}
            apps={apps.data ?? []}
            containers={monitoring?.containers ?? []}
            databases={databases.data ?? []}
            services={canManage ? (services.data ?? []) : []}
            selected={selected}
            setSelected={setSelected}
            onOpen={setDialog}
          />
        ) : null}
      </ShellPanel>
      {dialog && (
        <ProjectActions
          dialog={dialog}
          organizationId={organizationId}
          close={(changed) => {
            if (changed) setSelected(new Set())
            setDialog(null)
          }}
        />
      )}
    </ShellPage>
  )
}

function EmptyState({
  isGitHubConnected,
  onCreateApp,
}: {
  isGitHubConnected: boolean
  onCreateApp: () => void
}): React.JSX.Element {
  const { t } = useTranslation("apps")
  return (
    <div className="rounded-lg border border-dashed border-panel-border bg-panel-inset px-6 py-12 text-center">
      <p className="text-sm font-semibold text-foreground">
        {t("list.emptyTitle")}
      </p>
      <p className="mt-2 text-sm leading-6 text-muted-foreground">
        {isGitHubConnected
          ? t("list.emptyConnected")
          : t("list.emptyDisconnected")}
      </p>
      <div className="mt-5 flex justify-center gap-2">
        {isGitHubConnected ? (
          <Button size="sm" onClick={onCreateApp}>
            {t("gettingStarted.createApp")}
          </Button>
        ) : (
          <Button size="sm" variant="outline" asChild>
            <Link
              to="/settings/git-providers/$slug"
              params={{ slug: "github" }}
            >
              {t("gettingStarted.connectGithub")}
            </Link>
          </Button>
        )}
      </div>
    </div>
  )
}

function AppsTreeSkeleton(): React.JSX.Element {
  const { t } = useTranslation("apps")
  return (
    <div className="grid gap-2" aria-busy="true" aria-label={t("list.loading")}>
      {Array.from({ length: 4 }).map((_, index) => (
        <Skeleton key={index} className="h-14 w-full rounded-lg" />
      ))}
    </div>
  )
}

export const Route = createFileRoute("/_authed/orgs/$orgSlug/apps/")({
  head: createPageHead("applications"),
  loader: async ({ preload, parentMatchPromise }) => {
    if (!preload || typeof window === "undefined") return
    const { loaderData } = await parentMatchPromise
    if (loaderData) {
      void getQueryClient().prefetchQuery(
        applicationProjectsQuery(loaderData.organization.id)
      )
    }
  },
  component: AppsPage,
})
