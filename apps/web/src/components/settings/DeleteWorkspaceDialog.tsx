// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { useNavigate } from "@tanstack/react-router"
import { useTranslation } from "react-i18next"
import { RiDeleteBinLine } from "@remixicon/react"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogMedia,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@workspace/ui/components/alert-dialog"
import { Input } from "@workspace/ui/components/input"
import { Label } from "@workspace/ui/components/label"
import { usePendingAction } from "../../lib/hooks/use-pending-action"
import {
  useDeleteOrganization,
  useOrganizationDeletionPreview,
  useOrganizations,
} from "../../lib/organizations"
import { WorkspaceDeletionInventory } from "./WorkspaceDeletionInventory"
import type { OrganizationSummary } from "@ploydok/shared"

interface Props {
  organization: OrganizationSummary
  children: React.ReactElement
}

export function DeleteWorkspaceDialog({ organization, children }: Props) {
  const { t } = useTranslation("settings")
  const [open, setOpen] = React.useState(false)
  const [confirm, setConfirm] = React.useState("")
  const inputId = React.useId()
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
  const allowed = ready && name.length > 0 && confirm === name

  const remove = usePendingAction(
    async () => {
      if (!allowed) return
      const next = organizations?.find((org) => org.id !== organization.id)
      await deletion.mutateAsync({
        slug: organization.slug,
        confirm,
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
      setOpen(false)
    },
    { keepPendingOnSuccess: true }
  )

  function reset() {
    setConfirm("")
    deletion.reset()
  }

  return (
    <AlertDialog
      open={open}
      onOpenChange={(value) => {
        if (remove.pending) return
        reset()
        setOpen(value)
      }}
    >
      <AlertDialogTrigger asChild>{children}</AlertDialogTrigger>
      <AlertDialogContent className="max-w-lg min-w-0 grid-cols-[minmax(0,1fr)] gap-4 sm:max-w-lg">
        <AlertDialogHeader>
          <AlertDialogMedia className="bg-destructive/10 text-destructive">
            <RiDeleteBinLine aria-hidden="true" />
          </AlertDialogMedia>
          <AlertDialogTitle className="min-w-0 [overflow-wrap:anywhere]">
            {t("workspace.deleteConfirm", { name })}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {t("workspace.deleteBody")}
          </AlertDialogDescription>
        </AlertDialogHeader>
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
        {ready && (
          <div className="grid min-w-0 gap-2">
            <Label htmlFor={inputId} className="block [overflow-wrap:anywhere]">
              {t("workspace.typeToConfirm", { name })}
            </Label>
            <Input
              id={inputId}
              value={confirm}
              autoComplete="off"
              spellCheck={false}
              disabled={remove.pending}
              onChange={(event) => setConfirm(event.target.value)}
            />
          </div>
        )}
        {remove.pending && (
          <p role="status" className="text-sm text-muted-foreground">
            {t("workspace.deletion.progress")}
          </p>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={remove.pending}>
            {t("common:cancel")}
          </AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={!allowed}
            loading={remove.pending}
            onClick={(event) => {
              event.preventDefault()
              if (allowed && !remove.pending) {
                void remove.run().catch(() => setConfirm(""))
              }
            }}
            className="bg-destructive text-white hover:bg-destructive/90"
          >
            {remove.pending
              ? t("workspace.deleting")
              : t("workspace.deleteWorkspace")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
