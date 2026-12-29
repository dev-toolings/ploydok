// SPDX-License-Identifier: AGPL-3.0-only
import { useTranslation } from "react-i18next"
import { RiLoader4Line } from "@remixicon/react"
import { useNavigate } from "@tanstack/react-router"
import {
  appDeploymentPath,
  useCurrentOrganizationSlug,
} from "../../lib/organizations"
import { useWorkspaceDeployments } from "../../lib/workspace-deployments"
import type * as React from "react"

// The API counts every running build, but the shortcut only needs the latest.
const RUNNING = { page: 1, pageSize: 1, status: "running" } as const

export function BuildActivityIndicator(): React.JSX.Element | null {
  const { t } = useTranslation("common")
  const navigate = useNavigate()
  const orgSlug = useCurrentOrganizationSlug()
  const { data } = useWorkspaceDeployments(orgSlug ?? "", RUNNING)
  const latest = data?.deployments[0]
  if (!orgSlug || !latest || !data.summary.running) return null

  const label = t("buildActivity.label", { count: data.summary.running })
  const href = appDeploymentPath(orgSlug, latest.appId, latest.id)

  return (
    <button
      type="button"
      onClick={() => void navigate({ href })}
      title={t("buildActivity.open")}
      aria-label={`${label}. ${t("buildActivity.open")}`}
      className="flex h-9 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground disabled:hover:bg-transparent"
    >
      <RiLoader4Line
        className="size-4 animate-spin text-primary"
        aria-hidden="true"
      />
      <span className="hidden whitespace-nowrap sm:inline">{label}</span>
    </button>
  )
}
