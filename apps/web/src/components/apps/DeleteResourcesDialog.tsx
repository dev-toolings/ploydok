// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import { DeleteDialog } from "../i18n/delete-dialog"
import { useMe } from "../../lib/auth"
import { useDeleteResources } from "../../lib/resource-deletion"
import type { NamedResource } from "../../lib/resource-deletion"

export function DeleteResourcesDialog({
  resources,
  close,
}: {
  resources: Array<NamedResource>
  close: (changed: boolean) => void
}) {
  const { t } = useTranslation("apps")
  const { data: me } = useMe()
  const deletion = useDeleteResources()
  // After a partial failure, only the refused resources are left to retry.
  const failures = deletion.data ?? []
  const [remaining, setRemaining] = React.useState(resources)
  const needs2FA =
    Boolean(me?.needs_second_factor) &&
    remaining.some(({ type }) => type === "app")
  return (
    <DeleteDialog
      kind="resources"
      title={t("projects.deleteSelectedTitle", { count: remaining.length })}
      name={`delete ${remaining.length}`}
      open
      onOpenChange={(open) => {
        if (!open) close(remaining.length < resources.length)
      }}
      blocked={needs2FA}
      onConfirm={async () => {
        const failed = await deletion.mutateAsync(remaining)
        const accepted = remaining.length - failed.length
        if (accepted > 0)
          toast.success(t("projects.deletionStarted", { count: accepted }))
        // The parent unmounts the dialog on success.
        if (!failed.length) close(true)
        else setRemaining(failed.map(({ resource }) => resource))
        return false
      }}
    >
          <ul className="grid scrollbar-thin max-h-48 min-w-0 gap-2 overflow-y-auto rounded-xl border border-border p-3 text-sm">
            {remaining.map((resource) => {
              const failure = failures.find(
                (item) =>
                  item.resource.type === resource.type &&
                  item.resource.id === resource.id
              )
              return (
                <li key={`${resource.type}:${resource.id}`} className="min-w-0">
                  <div className="flex min-w-0 justify-between gap-3">
                    <span className="truncate font-medium">
                      {resource.name}
                    </span>
                    <span className="shrink-0 text-muted-foreground">
                      {t(`projects.${resource.type}`)}
                    </span>
                  </div>
                  {failure && !deletion.isPending && (
                    <p role="alert" className="text-xs text-destructive">
                      {failure.message}
                    </p>
                  )}
                </li>
              )
            })}
          </ul>
      {needs2FA ? (
        <p role="alert" className="text-sm text-destructive">
          {t("actions.need2fa")}
        </p>
      ) : null}
    </DeleteDialog>
  )
}
