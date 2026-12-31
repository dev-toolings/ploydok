// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { useNavigate } from "@tanstack/react-router"
import { useTranslation } from "react-i18next"
import {
  useDeleteOrganization,
  useOrganizationDeletionPreview,
  useOrganizations,
} from "../../lib/organizations"
import { DeleteDialog } from "../i18n/delete-dialog"
import { WorkspaceDeletionInventory } from "./WorkspaceDeletionInventory"
import type { OrganizationSummary } from "@ploydok/shared"

interface Props {
  organization: OrganizationSummary
  /** The button that opens the dialog. */
  children: React.ReactElement<{ onClick?: () => void }>
}

export function DeleteWorkspaceDialog({ organization, children }: Props) {
  const { t } = useTranslation("settings")
  const [open, setOpen] = React.useState(false)
  const inventory = useOrganizationDeletionPreview(organization, open)
  const deletion = useDeleteOrganization()
  const { data: organizations } = useOrganizations()
  const navigate = useNavigate()
  const preview = inventory.data
  const name = preview?.organization.name ?? organization.name
  const error = deletion.error ?? inventory.error
  const ownerOnly = error?.code === "FORBIDDEN"
  const mismatch = preview && preview.organization.id !== organization.id
  const ready =
    preview && !preview.busy && !inventory.isFetching && !mismatch && !error

  async function remove() {
    if (!ready) return false
    const next = organizations?.find((org) => org.id !== organization.id)
    await deletion.mutateAsync({
      slug: organization.slug,
      confirm: name,
      revision: preview.revision,
    })
    if (next) {
      await navigate({
        to: "/orgs/$orgSlug/dashboard",
        params: { orgSlug: next.slug },
        replace: true,
      })
    } else {
      await navigate({ to: "/dashboard", replace: true })
    }
    return true
  }

  function reset() {
    deletion.reset()
  }

  return (
    <>
      {React.cloneElement(children, { onClick: () => setOpen(true) })}
      <DeleteDialog
        kind="workspace"
        name={name}
        open={open}
        onOpenChange={(value) => {
          reset()
          setOpen(value)
        }}
        blocked={!ready && !deletion.isPending}
        // The inventory explains the failure.
        errorMessage={() => null}
        onConfirm={remove}
      >
        <WorkspaceDeletionInventory
          preview={preview}
          loading={inventory.isFetching || inventory.isPending}
          error={
            ownerOnly
              ? "ownerOnly"
              : error?.code === "SECOND_FACTOR_REQUIRED"
                ? "secondFactor"
                : error?.code === "ORGANIZATION_BUSY"
                  ? "busy"
                  : mismatch || error?.code === "ORGANIZATION_CHANGED"
                    ? "changed"
                    : deletion.error
                      ? "cleanupFailed"
                      : inventory.error
                        ? "failed"
                        : undefined
          }
          onRetry={() => {
            reset()
            void inventory.refetch()
          }}
        />
        {deletion.isPending && (
          <p role="status" className="text-sm text-muted-foreground">
            {t("workspace.deletion.progress")}
          </p>
        )}
      </DeleteDialog>
    </>
  )
}
