// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { Link, useNavigate } from "@tanstack/react-router"
import { useTranslation } from "react-i18next"
import { RiArrowRightLine } from "@remixicon/react"
import { Button } from "@workspace/ui/components/button"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@workspace/ui/components/select"
import { appDeploymentPath, organizationPath } from "../../lib/organizations"
import { productionEnvironment } from "../../lib/application-projects"
import {
  useWorkspaceDeploymentActions,
  useWorkspaceDeployments,
} from "../../lib/workspace-deployments"
import { ShellPanel } from "../layout/AppShell"
import { BUILD_STATUS_KEY, DeploymentsTable } from "./DeploymentsTable"
import type { Build, BuildStatus, ProjectOverview } from "@ploydok/shared"

export function ProjectDeployments({
  orgSlug,
  overview,
  compact,
}: {
  orgSlug: string
  overview: ProjectOverview
  compact: boolean
}) {
  const { t } = useTranslation(["workspace", "apps"])
  const navigate = useNavigate()
  const [page, setPage] = React.useState(1)
  const [appId, setAppId] = React.useState("")
  const [status, setStatus] = React.useState<BuildStatus>()
  const apps = overview.resources.filter((r) => r.type === "app")
  const projectId = overview.project.id
  const result = useWorkspaceDeployments(
    orgSlug,
    {
      page,
      pageSize: compact ? 3 : 20,
      appId: appId || undefined,
      status,
    },
    apps.map((r) => r.id),
    projectId,
    overview.environmentId
  )
  const actions = useWorkspaceDeploymentActions(orgSlug)
  const data = result.data
  const builds = data?.deployments ?? []
  function apply(
    action: typeof actions.rollback | typeof actions.cancel,
    build: Build
  ) {
    const row = builds.find((b) => b.id === build.id)
    if (row) action.mutate({ appId: row.app.id, buildId: row.id })
  }

  return (
    <ShellPanel
      title={compact ? t("dashboard.recent.title") : t("deployments.history")}
      description={
        data
          ? t("apps:projectView.deploymentSummary", {
              total: data.summary.total,
              active: data.summary.pending + data.summary.running,
              failed: data.summary.failed,
            })
          : result.isLoading
            ? (
                <span
                  aria-busy="true"
                  className="inline-block h-4 w-56 max-w-full rounded align-middle skeleton-surface"
                />
              )
            : undefined
      }
      action={
        compact ? (
          <Button variant="outline" size="sm" asChild>
            <Link
              to="/orgs/$orgSlug/projects/$projectId"
              params={{ orgSlug, projectId }}
              search={{
                tab: "deployments",
                environmentId: overview.environmentId ?? productionEnvironment,
              }}
            >
              {t("dashboard.viewAll")}
              <RiArrowRightLine />
            </Link>
          </Button>
        ) : (
          <div className="flex flex-wrap gap-2">
            <Select
              value={appId || "all"}
              onValueChange={(v) => {
                setAppId(v === "all" ? "" : v)
                setPage(1)
              }}
            >
              <SelectTrigger
                aria-label={t("deployments.application")}
                className="max-w-60"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">
                  {t("deployments.allApplications")}
                </SelectItem>
                {apps.map((app) => (
                  <SelectItem key={app.id} value={app.id}>
                    {app.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select
              value={status ?? "all"}
              onValueChange={(v) => {
                setStatus(v === "all" ? undefined : (v as BuildStatus))
                setPage(1)
              }}
            >
              <SelectTrigger aria-label={t("deployments.status")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">
                  {t("deployments.allStatuses")}
                </SelectItem>
                {Object.entries(BUILD_STATUS_KEY).map(([key, label]) => (
                  <SelectItem key={key} value={key}>
                    {t("apps:" + label)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )
      }
    >
      {result.error ? (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 text-sm text-destructive"
        >
          {result.error.message}
          <Button
            size="sm"
            variant="outline"
            loading={result.isFetching}
            onClick={() => void result.refetch()}
          >
            {t("common:retry")}
          </Button>
        </div>
      ) : (
        <div className="min-w-0 overflow-x-auto rounded-xl bg-panel-inset">
          <DeploymentsTable
            builds={builds}
            isLoading={result.isLoading}
            showApplication
            paginate={false}
            flush
            onSelectBuild={(id) => {
              const row = builds.find((b) => b.id === id)
              if (row)
                void navigate({
                  href: appDeploymentPath(orgSlug, row.app.id, id),
                })
            }}
            appDeploymentsHref={(app) =>
              organizationPath(orgSlug, `apps/${app.id}/deployments`)
            }
            onRollback={(build) => apply(actions.rollback, build)}
            onCancel={(build) => apply(actions.cancel, build)}
            canManage={data?.canManage ?? false}
          />
        </div>
      )}
      {!compact && data && (page > 1 || data.pagination.hasNext) && (
        <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
          <span className="mr-auto text-sm text-muted-foreground">
            {t("deployments.count", {
              count: data.pagination.total,
              page,
              pages: Math.max(data.pagination.totalPages, 1),
            })}
          </span>
          <Button
            size="sm"
            variant="outline"
            disabled={page <= 1}
            onClick={() => setPage(page - 1)}
          >
            {t("common:previous")}
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={!data.pagination.hasNext}
            onClick={() => setPage(page + 1)}
          >
            {t("common:next")}
          </Button>
        </div>
      )}
    </ShellPanel>
  )
}
