// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import { Button } from "@workspace/ui/components/button"
import { Input } from "@workspace/ui/components/input"
import { Label } from "@workspace/ui/components/label"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../i18n/dialog"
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
  const [confirm, setConfirm] = React.useState("")
  const confirmId = React.useId()
  const { data: me } = useMe()
  const deletion = useDeleteResources()
  // After a partial failure, only the refused resources are left to retry.
  const failures = deletion.data ?? []
  const [remaining, setRemaining] = React.useState(resources)
  const expected = `delete ${remaining.length}`
  const needs2FA =
    Boolean(me?.needs_second_factor) &&
    remaining.some(({ type }) => type === "app")
  const cancel = () => {
    if (!deletion.isPending) close(remaining.length < resources.length)
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) cancel()
      }}
    >
      <DialogContent className="sm:max-w-md">
        <form
          className="grid min-w-0 gap-5"
          onSubmit={(event) => {
            event.preventDefault()
            if (confirm !== expected || needs2FA || deletion.isPending) return
            deletion.mutate(remaining, {
              onSuccess: (failed) => {
                const accepted = remaining.length - failed.length
                if (accepted > 0)
                  toast.success(
                    t("projects.deletionStarted", { count: accepted })
                  )
                if (!failed.length) return close(true)
                setRemaining(failed.map(({ resource }) => resource))
                setConfirm("")
              },
            })
          }}
        >
          <DialogHeader>
            <DialogTitle>
              {t("projects.deleteSelectedTitle", { count: remaining.length })}
            </DialogTitle>
            <DialogDescription>
              {t("projects.deleteSelectedHint")}
            </DialogDescription>
          </DialogHeader>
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
          ) : (
            <div className="grid gap-2">
              <Label htmlFor={confirmId}>
                {t("projects.deleteSelectedConfirm", { expected })}
              </Label>
              <Input
                id={confirmId}
                value={confirm}
                placeholder={expected}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                disabled={deletion.isPending}
                onChange={(event) => setConfirm(event.target.value)}
              />
            </div>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={deletion.isPending}
              onClick={cancel}
            >
              {t("common:cancel")}
            </Button>
            <Button
              type="submit"
              variant="destructive"
              loading={deletion.isPending}
              disabled={confirm !== expected || needs2FA}
            >
              {t("common:delete")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
