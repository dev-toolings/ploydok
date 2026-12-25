// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { createFileRoute } from "@tanstack/react-router"
import { useTranslation } from "react-i18next"
import { createPageHead } from "../../../../../../lib/page-metadata"
import { BuildDetail } from "../../../../../../components/apps/BuildDetail"
import { useApp, useBuilds } from "../../../../../../lib/apps"
import { organizationPath } from "../../../../../../lib/organizations"

function AppDeploymentPage(): React.JSX.Element {
  const { t } = useTranslation("apps")
  const { orgSlug, id: appId, buildId } = Route.useParams()
  const { data: builds, isPending, error } = useBuilds(appId)
  const { data: app } = useApp(appId)
  const build = builds?.find((item) => item.id === buildId)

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
    <BuildDetail
      appId={appId}
      buildId={buildId}
      build={build}
      isLoading={isPending}
      backHref={organizationPath(orgSlug, `apps/${appId}/deployments`)}
      appName={app?.name}
    />
  )
}

export const Route = createFileRoute(
  "/_authed/orgs/$orgSlug/apps/$id/deployments_/$buildId"
)({
  head: createPageHead("deployments"),
  component: AppDeploymentPage,
})
