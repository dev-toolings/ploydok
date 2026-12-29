// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { Button } from "@workspace/ui/components/button"
import { useTranslation } from "react-i18next"
import { RiServerLine } from "@remixicon/react"
import { formatTemplateVersion } from "@ploydok/shared"
import { ApplicationProjectSelect } from "../apps/ApplicationProjectSelect"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../i18n/dialog"

interface InstallDialogProps {
  open: boolean
  organizationId: string
  initialApplicationProjectId?: string
  initialApplicationEnvironmentId?: string
  templateName: string
  templateVersion: string
  isPending: boolean
  onConfirm: (
    applicationProjectId?: string,
    applicationEnvironmentId?: string
  ) => void
  onCancel: () => void
}

export function InstallDialog({
  open,
  organizationId,
  initialApplicationProjectId,
  initialApplicationEnvironmentId,
  templateName,
  templateVersion,
  isPending,
  onConfirm,
  onCancel,
}: InstallDialogProps): React.JSX.Element {
  const { t } = useTranslation("services")
  const [projectId, setProjectId] = React.useState(initialApplicationProjectId)
  const [environmentId, setEnvironmentId] = React.useState(
    initialApplicationEnvironmentId
  )
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => (!o && !isPending ? onCancel() : undefined)}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <RiServerLine className="size-5 text-muted-foreground" />
            {t("install.title", { name: templateName })}
          </DialogTitle>
          <DialogDescription>
            {t("install.body", {
              name: templateName,
              version: formatTemplateVersion(templateVersion),
            })}
          </DialogDescription>
        </DialogHeader>

        <ApplicationProjectSelect
          organizationId={organizationId}
          value={projectId}
          environmentId={environmentId}
          onEnvironmentChange={setEnvironmentId}
          onChange={setProjectId}
          disabled={isPending}
        />

        <div className="rounded-md border border-amber-500/30 bg-warn-100 px-3 py-2 text-xs text-warn-700 dark:bg-[#432004]/60 dark:text-[#fdc700]">
          {t("install.hostHint")}
        </div>

        <DialogFooter className="gap-2">
          <Button
            type="button"
            variant="outline"
            onClick={onCancel}
            disabled={isPending}
          >
            {t("common:cancel")}
          </Button>
          <Button
            type="button"
            onClick={() =>
              onConfirm(projectId || undefined, environmentId || undefined)
            }
            loading={isPending}
          >
            {isPending ? t("install.installing") : t("install.submit")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
