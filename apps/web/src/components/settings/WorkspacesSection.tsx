// SPDX-License-Identifier: AGPL-3.0-only
import { Link } from "@tanstack/react-router"
import { RiArrowRightSLine, RiBuilding2Line } from "@remixicon/react"
import { useTranslation } from "react-i18next"
import { Button } from "@workspace/ui/components/button"
import { Skeleton } from "@workspace/ui/components/skeleton"
import { useOrganizations } from "../../lib/organizations"
import { DeleteWorkspaceDialog } from "./DeleteWorkspaceDialog"
import type * as React from "react"
import type { OrganizationSummary } from "@ploydok/shared"

export function WorkspacesSection(): React.JSX.Element {
  const { t } = useTranslation("settings")
  const { data: organizations, isLoading } = useOrganizations()

  return (
    <section
      aria-label={t("workspace.listTitle")}
      className="rounded-2xl bg-panel p-5"
    >
      <header className="mb-4 flex items-start justify-between gap-4">
        <div>
          <p className="font-sans text-xs text-muted-foreground">
            {t("account")}
          </p>
          <h2 className="mt-1 text-base font-medium text-foreground">
            {t("workspace.listTitle")}
          </h2>
          <p className="mt-0.5 text-sm text-muted-foreground">
            {t("workspace.listDescription")}
          </p>
        </div>
      </header>

      {isLoading ? (
        <div className="space-y-2">
          <Skeleton className="h-14 w-full rounded-md" />
          <Skeleton className="h-14 w-full rounded-md" />
        </div>
      ) : organizations && organizations.length > 0 ? (
        <ul className="flex flex-col divide-y divide-border">
          {organizations.map((org) => (
            <WorkspaceRow key={org.id} organization={org} />
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted-foreground">{t("workspace.empty")}</p>
      )}
    </section>
  )
}

function WorkspaceRow({
  organization,
}: {
  organization: OrganizationSummary
}): React.JSX.Element {
  const { t } = useTranslation("settings")
  const name = organization.name

  return (
    <li className="flex items-center gap-3 py-3 first:pt-0 last:pb-0">
      <span className="flex size-9 shrink-0 items-center justify-center rounded-md border border-border bg-background">
        <RiBuilding2Line className="size-4 text-muted-foreground" />
      </span>
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium text-foreground">
          {organization.name}
          {organization.is_default ? (
            <span className="ml-2 inline-flex rounded border border-border bg-muted px-1.5 py-0.5 font-sans text-xs text-muted-foreground">
              {t("workspace.default")}
            </span>
          ) : null}
        </p>
        <p className="truncate font-mono text-xs text-muted-foreground">
          {organization.slug}
        </p>
      </div>

      <Button asChild size="sm" variant="ghost" className="shrink-0 gap-1">
        <Link
          to="/orgs/$orgSlug/settings/general"
          params={{ orgSlug: organization.slug }}
        >
          {t("common:open")}
          <RiArrowRightSLine className="size-3.5" />
        </Link>
      </Button>

      <DeleteWorkspaceDialog organization={organization}>
        <Button
          size="sm"
          variant="outline"
          aria-label={t("workspace.deletion.title", { name })}
          className="shrink-0 border-destructive/40 text-destructive hover:bg-destructive/10 hover:text-destructive"
        >
          {t("common:delete")}
        </Button>
      </DeleteWorkspaceDialog>
    </li>
  )
}
