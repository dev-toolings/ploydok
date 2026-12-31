// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { RiDeleteBinLine } from "@remixicon/react"
import { Button } from "@workspace/ui/components/button"
import { useTranslation } from "react-i18next"
import { DeleteDialog } from "../i18n/delete-dialog"
import { CdnRemovalAlert } from "./CdnRemovalAlert"

/** The dialog closes once the removal is sent: the row shows the progress. */
export function DeleteAddressButton({
  hostname,
  description,
  cdn = false,
  loading,
  lockReason,
  onConfirm,
}: {
  hostname: string
  /** Replaces the default consequences. */
  description?: string
  /** The CDN of the app uses this hostname: warn that it goes away too. */
  cdn?: boolean
  loading?: boolean
  lockReason?: string
  onConfirm: () => void
}): React.JSX.Element {
  const { t } = useTranslation("apps")
  const [open, setOpen] = React.useState(false)
  return (
    <>
      <Button
        size="icon-sm"
        variant="ghost"
        className="text-destructive hover:text-destructive"
        loading={loading}
        disabled={Boolean(lockReason)}
        title={lockReason ?? t("domains.removeDomain")}
        aria-label={`${t("domains.removeDomain")}: ${hostname}`}
        onClick={() => setOpen(true)}
      >
        <RiDeleteBinLine className="size-4" aria-hidden="true" />
      </Button>
      <DeleteDialog
        kind="address"
        name={hostname}
        description={description}
        action={cdn ? t("domains.removeWithCdn") : undefined}
        open={open}
        onOpenChange={setOpen}
        onConfirm={onConfirm}
      >
        {cdn ? <CdnRemovalAlert hostname={hostname} /> : null}
      </DeleteDialog>
    </>
  )
}
