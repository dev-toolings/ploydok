// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { Link, createFileRoute, redirect } from "@tanstack/react-router"
import { useQuery } from "@tanstack/react-query"
import { useTranslation } from "react-i18next"
import {
  RiArrowLeftLine,
  RiKey2Line,
  RiLayoutGridLine,
  RiNodeTree,
  RiPulseLine,
  RiRocketLine,
} from "@remixicon/react"
import { Button } from "@workspace/ui/components/button"
import { Skeleton } from "@workspace/ui/components/skeleton"
import { ShellPage } from "../../../../../components/layout/AppShell"
import {
  NewResourceMenu,
  ProjectActions,
} from "../../../../../components/apps/ProjectActions"
import { ProjectEnvironments } from "../../../../../components/apps/ProjectEnvironments"
import {
  applicationProjectsQuery,
  productionEnvironment,
  projectEntryEnvironments,
  projectPath,
} from "../../../../../lib/application-projects"
import { getQueryClient } from "../../../../../lib/query-client"
import { ProjectResources } from "../../../../../components/apps/ProjectMonitoring"
import { ProjectDeployments } from "../../../../../components/apps/ProjectDeployments"
import { ApiError, apiFetch } from "../../../../../lib/api"
import { useCurrentOrganization } from "../../../../../lib/organizations"
import { LocalDateTime } from "../../../../../lib/time-zone"
import { createPageHead } from "../../../../../lib/page-metadata"
import type { ProjectDialog } from "../../../../../components/apps/ProjectActions"
import type { ProjectOverview } from "@ploydok/shared"

const SharedVariables = React.lazy(
  () => import("../../../../../components/apps/SharedVariables")
)
const ProjectArchitecture = React.lazy(
  () => import("../../../../../components/apps/ProjectArchitecture")
)

const tabs = [
  ["overview", RiLayoutGridLine],
  ["architecture", RiNodeTree],
  ["variables", RiKey2Line],
  ["monitoring", RiPulseLine],
  ["deployments", RiRocketLine],
] as const
type Tab = (typeof tabs)[number][0]

export const Route = createFileRoute(
  "/_authed/orgs/$orgSlug/projects/$projectId"
)({
  head: createPageHead("applicationProject"),
  validateSearch: (
    input: Record<string, unknown>
  ): { tab?: Tab; environmentId?: string } => ({
    tab: tabs.find(([id]) => id === input.tab)?.[0],
    environmentId:
      typeof input.environmentId === "string" && input.environmentId
        ? input.environmentId
        : undefined,
  }),
  loaderDeps: ({ search: { tab, environmentId } }) => ({ tab, environmentId }),
  loader: async ({ deps, params, parentMatchPromise }) => {
    if (deps.environmentId) return
    const { loaderData } = await parentMatchPromise
    if (!loaderData) return
    const inventory = await getQueryClient().fetchQuery(
      applicationProjectsQuery(loaderData.organization.id)
    )
    const environmentId = projectEntryEnvironments(inventory).get(
      params.projectId
    )
    if (environmentId && environmentId !== productionEnvironment) {
      throw redirect({
        to: "/orgs/$orgSlug/projects/$projectId",
        params,
        search: { tab: deps.tab, environmentId },
        replace: true,
      })
    }
  },
  component: ProjectPage,
})

function ProjectPage() {
  const org = useCurrentOrganization()
  const { projectId } = Route.useParams()
  return org ? (
    <ProjectView key={org.id + ":" + projectId} organizationId={org.id} />
  ) : (
    <Skeleton className="h-32" />
  )
}

function ProjectView({ organizationId }: { organizationId: string }) {
  const { t } = useTranslation("apps")
  const { orgSlug, projectId } = Route.useParams()
  const { tab: requestedTab = "overview", environmentId: selected } =
    Route.useSearch()
  const environmentId =
    selected === productionEnvironment ? undefined : selected
  const navigate = Route.useNavigate()
  const selectEnvironment = (id?: string) =>
    navigate({
      search: { tab: requestedTab, environmentId: id ?? productionEnvironment },
    })
  const [dialog, setDialog] = React.useState<ProjectDialog | null>(null)
  const query = useQuery({
    queryKey: [
      "application-projects",
      organizationId,
      projectId,
      "overview",
      environmentId ?? null,
    ],
    queryFn: () =>
      apiFetch<ProjectOverview>(
        projectPath(organizationId, projectId, "overview", environmentId)
      ),
    retry: (count, error) =>
      !(error instanceof ApiError && error.status < 500) && count < 2,
    refetchInterval: ({ state }) =>
      state.error instanceof ApiError && [403, 404].includes(state.error.status)
        ? false
        : state.data?.diskPending
          ? 3000
          : requestedTab === "monitoring"
            ? 5000
            : 15000,
  })
  const data = query.data
  const back = (
    <Button asChild size="sm" variant="outline">
      <Link to="/orgs/$orgSlug/apps" params={{ orgSlug }}>
        <RiArrowLeftLine />
        {t("list.title")}
      </Link>
    </Button>
  )
  if (query.error || !data)
    return (
      <ShellPage title={t("projects.field")} actions={back}>
        {query.error ? (
          <div
            role="alert"
            className="flex items-center gap-3 text-sm text-destructive"
          >
            {query.error instanceof ApiError && query.error.status === 404
              ? t("projectView.missing")
              : query.error.message}
            <Button
              size="sm"
              variant="outline"
              loading={query.isFetching}
              onClick={() => void query.refetch()}
            >
              {t("common:retry")}
            </Button>
          </div>
        ) : (
          <Skeleton className="h-48 w-full" aria-label={t("common:loading")} />
        )}
      </ShellPage>
    )
  const available = tabs.filter(
    ([id]) => data.canManage || (id !== "variables" && id !== "architecture")
  )
  const tab = available.find(([id]) => id === requestedTab)?.[0] ?? "overview"
  return (
    <ShellPage
      title={data.project.name}
      eyebrow={t("projects.field")}
      actions={
        <>
          {back}
          <ProjectEnvironments
            organizationId={organizationId}
            overview={data}
            select={selectEnvironment}
          />
          {data.canManage && (
            <NewResourceMenu
              project={data.project}
              environmentId={environmentId}
              orgSlug={orgSlug}
              onOpen={setDialog}
              showLabel
            />
          )}
        </>
      }
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <nav
          className="flex flex-wrap gap-1 rounded-xl bg-panel p-1"
          aria-label={t("projects.field")}
        >
          {available.map(([id, Icon]) => (
            <Link
              key={id}
              to="/orgs/$orgSlug/projects/$projectId"
              params={{ orgSlug, projectId }}
              search={{
                tab: id === "overview" ? undefined : id,
                environmentId: selected ?? productionEnvironment,
              }}
              aria-current={tab === id ? "page" : undefined}
              className={`flex items-center gap-1.5 rounded-lg px-3 py-2 text-sm font-medium focus-visible:ring-2 focus-visible:ring-ring ${tab === id ? "bg-panel-inset text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"}`}
            >
              <Icon className="size-4" />
              {t(`projectView.${id}`)}
            </Link>
          ))}
        </nav>
        <span className="text-xs text-muted-foreground">
          {t("projectView.updated")}{" "}
          <LocalDateTime value={data.sampledAt} mode="time" />
        </span>
      </div>
      {data.monitoringUnavailable && (
        <p role="status" className="text-sm text-destructive">
          {t("projectView.unavailable")}
        </p>
      )}
      <React.Suspense
        fallback={
          <Skeleton className="h-52 w-full" aria-label={t("common:loading")} />
        }
      >
        {tab === "variables" && (
          <SharedVariables
            key={environmentId ?? "production"}
            organizationId={organizationId}
            overview={data}
          />
        )}
        {tab === "architecture" && (
          <ProjectArchitecture
            key={environmentId ?? "production"}
            organizationId={organizationId}
            orgSlug={orgSlug}
            overview={data}
          />
        )}
      </React.Suspense>
      {(tab === "overview" || tab === "monitoring") && (
        <ProjectResources
          key={environmentId ?? "production"}
          orgSlug={orgSlug}
          overview={data}
          monitoring={tab === "monitoring"}
        />
      )}
      {(tab === "overview" || tab === "deployments") && (
        <ProjectDeployments
          key={tab + ":" + (environmentId ?? "production")}
          orgSlug={orgSlug}
          overview={data}
          compact={tab === "overview"}
        />
      )}
      {dialog && (
        <ProjectActions
          organizationId={organizationId}
          dialog={dialog}
          close={() => {
            setDialog(null)
            void query.refetch()
          }}
        />
      )}
    </ShellPage>
  )
}
