// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { useTranslation } from "react-i18next"
import { TableFrame } from "@workspace/ui/components/table-frame"
import { Badge } from "@workspace/ui/components/badge"
import { Button } from "@workspace/ui/components/button"
import { Skeleton } from "@workspace/ui/components/skeleton"
import { RiRefreshLine } from "@remixicon/react"
import {
  useDeleteBackup,
  useTargetBackupInventory,
  useTargetBackups,
  useVerifyBackup,
} from "../../lib/backups"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../i18n/dialog"
import { DeleteDialog } from "../i18n/delete-dialog"
import { RestoreDialog } from "./RestoreDialog"
import type { Backup, BackupTarget, useRestoreBackup } from "../../lib/backups"

interface BackupsListProps {
  target: BackupTarget
  restoreLabel: string
  restore?: ReturnType<typeof useRestoreBackup>
  onBackupNow?: () => void
  backupNowLoading?: boolean
  canManage?: boolean
}

function formatSize(bytes: number | null, unavailable: string): string {
  if (bytes === null) return unavailable
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function formatDate(
  iso: string | null,
  lng: string,
  unavailable: string
): string {
  if (!iso) return unavailable
  return new Date(iso).toLocaleString(lng)
}

/** A backup has no name: its local date, in digits that any keyboard types. */
function backupStamp(backup: Backup): string {
  return backup.startedAt
    ? new Date(backup.startedAt).toLocaleString("sv-SE")
    : backup.id
}

function formatAge(
  ageSeconds: number | null,
  t: (key: string, options?: Record<string, unknown>) => string
): string {
  if (ageSeconds === null) return t("common:unavailable")
  const seconds = Math.max(0, Math.floor(ageSeconds))
  if (seconds < 60) return t("backupsList.ageSeconds", { count: seconds })
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return t("backupsList.ageMinutes", { count: minutes })
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return t("backupsList.ageHours", { count: hours })
  return t("backupsList.ageDays", { count: Math.floor(hours / 24) })
}

function StatusBadge({ status }: { status: Backup["status"] }) {
  const { t } = useTranslation("databases")
  const variant: Record<
    Backup["status"],
    "default" | "secondary" | "destructive"
  > = {
    succeeded: "default",
    running: "secondary",
    failed: "destructive",
  }
  return (
    <Badge variant={variant[status]}>{t(`backupsList.status.${status}`)}</Badge>
  )
}

export function BackupsList({
  target,
  restoreLabel,
  restore,
  onBackupNow,
  backupNowLoading,
  canManage = true,
}: BackupsListProps): React.JSX.Element {
  const { t, i18n } = useTranslation("databases")
  const {
    data: backups,
    isLoading,
    refetch: refetchBackups,
  } = useTargetBackups(target)
  const inventory = useTargetBackupInventory(target)
  const deleteBackup = useDeleteBackup(target)
  const verify = useVerifyBackup(target)
  const [toDelete, setToDelete] = React.useState<Backup | null>(null)
  const [toVerify, setToVerify] = React.useState<Backup | null>(null)
  const [restoreBackup, setRestoreBackup] = React.useState<Backup | null>(null)
  const [isRefreshing, setIsRefreshing] = React.useState(false)
  const inventoryById = React.useMemo(
    () =>
      new Map(
        (inventory.data ?? []).map((entry) => [entry.id, entry] as const)
      ),
    [inventory.data]
  )
  const refresh = React.useCallback(async () => {
    setIsRefreshing(true)
    try {
      await Promise.all([refetchBackups(), inventory.refetch()])
    } finally {
      setIsRefreshing(false)
    }
  }, [inventory.refetch, refetchBackups])
  const refreshButton = (
    <Button
      size="sm"
      variant="ghost"
      onClick={() => void refresh()}
      loading={isRefreshing}
      aria-label={t("backupsList.refreshAria")}
    >
      <RiRefreshLine className="size-4" />
      {t("common:refresh")}
    </Button>
  )
  const inventoryErrorMessage = inventory.isError ? (
    <p className="mb-2 text-xs text-destructive" role="status">
      {t("backupsList.inventoryUnavailable")}
    </p>
  ) : null

  if (isLoading) {
    return (
      <div
        className="space-y-2"
        aria-busy="true"
        aria-label={t("backup.loadingList")}
      >
        <Skeleton className="h-10 w-full rounded-md" />
        <Skeleton className="h-10 w-full rounded-md" />
      </div>
    )
  }

  if (!backups || backups.length === 0) {
    return (
      <div className="py-4 text-sm text-muted-foreground">
        <div className="mb-2 flex justify-end">{refreshButton}</div>
        {inventoryErrorMessage}
        {t("backupsList.empty")}{" "}
        {canManage && onBackupNow && (
          <Button
            variant="link"
            className="h-auto px-0"
            onClick={onBackupNow}
            loading={backupNowLoading}
          >
            {t("backupsList.createNow")}
          </Button>
        )}
      </div>
    )
  }

  return (
    <>
      <div className="mb-2 flex justify-end">{refreshButton}</div>
      {inventoryErrorMessage}
      <TableFrame>
        <table className="w-full text-sm">
          <thead>
            <tr>
              <th className="px-3 py-2 text-left font-medium text-muted-foreground">
                {t("backupsList.date")}
              </th>
              <th className="px-3 py-2 text-left font-medium text-muted-foreground">
                {t("backupsList.presence")}
              </th>
              <th className="px-3 py-2 text-left font-medium text-muted-foreground">
                {t("backupsList.age")}
              </th>
              <th className="px-3 py-2 text-left font-medium text-muted-foreground">
                {t("backupsList.destination")}
              </th>
              <th className="px-3 py-2 text-left font-medium text-muted-foreground">
                {t("backupsList.size")}
              </th>
              <th className="px-3 py-2 text-left font-medium text-muted-foreground">
                {t("common:status")}
              </th>
              <th className="px-3 py-2 text-left font-medium text-muted-foreground">
                {t("backupsList.encrypted")}
              </th>
              <th className="px-3 py-2 text-left font-medium text-muted-foreground">
                {t("common:actions")}
              </th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {backups.map((backup) => {
              const artifact = inventoryById.get(backup.id)
              const unavailable =
                inventory.isError ||
                backup.status !== "succeeded" ||
                artifact === undefined ||
                artifact.present === null ||
                artifact.probeError === "unreachable"
              const verified = !unavailable && artifact?.present === true
              return (
                <tr key={backup.id} className="hover:bg-muted/30">
                  <td className="px-3 py-2 tabular-nums">
                    {formatDate(
                      backup.startedAt,
                      i18n.language,
                      t("common:unavailable")
                    )}
                  </td>
                  <td className="px-3 py-2">
                    <Badge
                      variant={
                        unavailable
                          ? "secondary"
                          : verified
                            ? "default"
                            : "destructive"
                      }
                    >
                      {unavailable
                        ? t("backupsList.unavailable")
                        : verified
                          ? t("backupsList.present")
                          : t("backupsList.missing")}
                    </Badge>
                  </td>
                  <td className="px-3 py-2 tabular-nums">
                    {verified
                      ? formatAge(artifact?.ageSeconds ?? null, t)
                      : null}
                  </td>
                  <td className="px-3 py-2">
                    {backup.destinationKind === "s3"
                      ? t("backupsList.s3")
                      : t("backupsList.local")}
                  </td>
                  <td className="px-3 py-2 tabular-nums">
                    {verified
                      ? formatSize(
                          artifact?.sizeBytes ?? null,
                          t("common:unavailable")
                        )
                      : null}
                  </td>
                  <td className="px-3 py-2">
                    <StatusBadge status={backup.status} />
                    {backup.restoreCheckStatus && (
                      <p
                        className="mt-1 text-xs text-muted-foreground"
                        role="status"
                      >
                        {t("verification." + backup.restoreCheckStatus)} ·{" "}
                        {formatDate(
                          backup.restoreCheckedAt ?? null,
                          i18n.language,
                          t("common:unavailable")
                        )}
                      </p>
                    )}
                    {backup.error && (
                      <span
                        className="ml-2 text-xs text-destructive"
                        title={backup.error}
                      >
                        {backup.error.slice(0, 60)}
                      </span>
                    )}
                  </td>
                  <td className="px-3 py-2">
                    {backup.ageEncrypted
                      ? "age"
                      : t("backupsList.notEncrypted")}
                  </td>
                  <td className="flex items-center gap-2 px-3 py-2">
                    {canManage &&
                      backup.canVerify &&
                      backup.status === "succeeded" && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        loading={
                          verify.isPending && verify.variables === backup.id
                        }
                        disabled={deleteBackup.isPending}
                        onClick={() => setToVerify(backup)}
                      >
                        {t("verification.title")}
                      </Button>
                    )}
                    {canManage && restore && backup.status === "succeeded" && (
                      <Button
                        variant="outline"
                        size="sm"
                        loading={restore.isPending && restore.variables.backupId === backup.id}
                        disabled={restore.isPending && restore.variables.backupId !== backup.id}
                        onClick={() => setRestoreBackup(backup)}
                      >
                        {t("backupsList.restore")}
                      </Button>
                    )}
                    {canManage && (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="text-destructive hover:text-destructive"
                        onClick={() => setToDelete(backup)}
                      >
                        {t("common:delete")}
                      </Button>
                    )}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </TableFrame>
      <DeleteDialog
        kind="backup"
        name={toDelete ? backupStamp(toDelete) : ""}
        open={toDelete !== null}
        onOpenChange={(open) => {
          if (!open) setToDelete(null)
        }}
        // The mutation reports its own failure.
        errorMessage={() => null}
        onConfirm={() =>
          toDelete ? deleteBackup.mutateAsync(toDelete.id) : undefined
        }
      />
      {toVerify && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !verify.isPending) setToVerify(null)
          }}
        >
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{t("verification.title")}</DialogTitle>
              <DialogDescription>
                {t("verification.description", {
                  size: formatSize(toVerify.sizeBytes, t("common:unavailable")),
                })}
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button
                variant="outline"
                disabled={verify.isPending}
                onClick={() => setToVerify(null)}
              >
                {t("common:cancel")}
              </Button>
              <Button
                loading={verify.isPending}
                onClick={() =>
                  verify.mutate(toVerify.id, {
                    onSettled: () => setToVerify(null),
                  })
                }
              >
                {t("common:confirm")}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
      {restore && restoreBackup && (
        <RestoreDialog
          backup={restoreBackup}
          restore={restore}
          databaseName={restoreLabel}
          open
          onOpenChange={(open) => {
            if (!open) setRestoreBackup(null)
          }}
        />
      )}
    </>
  )
}
