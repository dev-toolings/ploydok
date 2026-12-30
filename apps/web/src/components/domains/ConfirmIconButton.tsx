// SPDX-License-Identifier: AGPL-3.0-only
import { useTranslation } from "react-i18next"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@workspace/ui/components/alert-dialog"
import { Button } from "@workspace/ui/components/button"
import { cn } from "@workspace/ui/lib/utils"
import { CdnRemovalAlert } from "./CdnRemovalAlert"
import type * as React from "react"

/** A row action that asks first. The dialog closes, so the row shows progress. */
export function ConfirmIconButton({
  label,
  hostname,
  icon,
  title,
  description,
  action,
  destructive = false,
  cdn = false,
  loading,
  lockReason,
  onConfirm,
}: {
  label: string
  hostname: string
  icon: React.ReactNode
  title: string
  description: string
  action: string
  destructive?: boolean
  /** The CDN of the app uses this hostname: warn that it goes away too. */
  cdn?: boolean
  loading?: boolean
  lockReason?: string
  onConfirm: () => void
}): React.JSX.Element {
  const { t } = useTranslation(["common", "apps"])
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button
          size="icon-sm"
          variant="ghost"
          className={cn(
            destructive && "text-destructive hover:text-destructive"
          )}
          loading={loading}
          disabled={Boolean(lockReason)}
          title={lockReason ?? label}
          aria-label={`${label}: ${hostname}`}
        >
          {icon}
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        {cdn && <CdnRemovalAlert hostname={hostname} />}
        <AlertDialogFooter>
          <AlertDialogCancel>{t("cancel")}</AlertDialogCancel>
          <AlertDialogAction
            className={cn(
              destructive &&
                "bg-destructive bg-none text-white hover:bg-destructive/90 hover:bg-none active:bg-none"
            )}
            onClick={onConfirm}
          >
            {cdn
              ? t(
                  destructive
                    ? "apps:domains.removeWithCdn"
                    : "apps:domains.switchWithCdn"
                )
              : action}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
