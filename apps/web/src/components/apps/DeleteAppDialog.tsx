// SPDX-License-Identifier: AGPL-3.0-only
import { useRouter } from "@tanstack/react-router"
import { useDeleteApp } from "../../lib/apps-mutations"
import { useCurrentOrganizationSlug } from "../../lib/organizations"
import { DeleteDialog } from "../i18n/delete-dialog"
import type * as React from "react"
import type { AppDetail } from "../../lib/apps"

interface DeleteAppDialogProps {
  app: AppDetail
  open: boolean
  onClose: () => void
  returnFocus: React.RefObject<HTMLElement | null>
}

export function DeleteAppDialog({
  app,
  open,
  onClose,
  returnFocus,
}: DeleteAppDialogProps): React.JSX.Element {
  const router = useRouter()
  const orgSlug = useCurrentOrganizationSlug()
  const deleteApp = useDeleteApp(app.id)

  return (
    <DeleteDialog
      kind="app"
      name={app.name}
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose()
      }}
      returnFocus={returnFocus}
      onConfirm={async () => {
        await deleteApp.mutateAsync()
        await router.navigate({ href: orgSlug ? `/orgs/${orgSlug}/apps` : "/apps" })
      }}
    />
  )
}
