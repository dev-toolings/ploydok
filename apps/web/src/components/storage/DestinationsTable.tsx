// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import {
  RiDeleteBinLine,
  RiEditLine,
  RiInboxUnarchiveLine,
  RiMoreLine,
  RiTestTubeLine,
} from "@remixicon/react"
import { useTranslation } from "react-i18next"
import { Badge } from "@workspace/ui/components/badge"
import { Button } from "@workspace/ui/components/button"
import { DataTable } from "@workspace/ui/components/data-table"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@workspace/ui/components/dropdown-menu"
import { testFailureKey } from "../../lib/storage-destinations"
import { LocalDateTime } from "../../lib/time-zone"
import { ProviderMark } from "./ProviderMark"
import type { ColumnDef } from "@workspace/ui/components/data-table"
import type { StorageDestination } from "../../lib/storage-destinations"

export type DestinationCheck = "test" | "restore" | "create"

/** Pending flags travel with the row, so the columns (and focus) stay stable. */
export interface DestinationRow {
  destination: StorageDestination
  pendingCheck: DestinationCheck | null
  deleting: boolean
}

interface DestinationHandlers {
  onTest: (destination: StorageDestination) => void
  /** Checks that write more than a small test file ask for a confirmation. */
  onConfirmCheck: (
    destination: StorageDestination,
    check: "restore" | "create"
  ) => void
  onEdit: (destination: StorageDestination) => void
  onDelete: (destination: StorageDestination) => void
}

export function DestinationsTable({
  rows,
  canManage,
  onTest,
  onConfirmCheck,
  onEdit,
  onDelete,
}: DestinationHandlers & {
  rows: Array<DestinationRow>
  canManage: boolean
}): React.JSX.Element {
  const { t } = useTranslation("storage")
  const hasR2 = rows.some(
    ({ destination }) => destination.provider === "cloudflare-r2"
  )
  const columns = React.useMemo<Array<ColumnDef<DestinationRow>>>(
    () => [
      {
        id: "name",
        header: t("nameColumn"),
        cell: ({ row }) => {
          const { destination } = row.original
          return (
            <div className="flex min-w-44 items-center gap-3">
              <ProviderMark provider={destination.provider} />
              <div className="min-w-0">
                <p className="max-w-56 break-words">{destination.name}</p>
                <p className="text-xs font-normal text-muted-foreground">
                  {t(`providers.${destination.provider}.name`)}
                </p>
              </div>
            </div>
          )
        },
      },
      {
        id: "endpoint",
        header: t("endpointColumn"),
        cell: ({ row }) => {
          const { destination } = row.original
          const location =
            (destination.kind === "local"
              ? destination.localPath
              : destination.endpoint) || t("notApplicable")
          return (
            <span
              className="block max-w-72 truncate font-mono text-xs font-normal text-muted-foreground"
              title={location}
            >
              {location}
            </span>
          )
        },
      },
      {
        id: "bucket",
        header: t("bucketColumn"),
        cell: ({ row }) => {
          const { destination } = row.original
          return (
            <div className="max-w-56 min-w-28">
              <p className="break-words">
                {destination.bucket || t("notApplicable")}
              </p>
              {destination.kind !== "local" && destination.region ? (
                <p className="text-xs font-normal text-muted-foreground">
                  {t("regionValue", { region: destination.region })}
                </p>
              ) : null}
            </div>
          )
        },
      },
      {
        id: "usage",
        header: t("usageColumn"),
        cell: ({ row }) => {
          const count = row.original.destination.usageCount
          return (
            <span className="font-normal whitespace-nowrap text-muted-foreground tabular-nums">
              {count > 0 ? t("usedBy", { count }) : t("unused")}
            </span>
          )
        },
      },
      {
        id: "lastTest",
        header: t("lastTestColumn"),
        cell: ({ row }) => {
          const { destination, pendingCheck } = row.original
          return (
            <CheckResult
              status={destination.lastTestStatus}
              date={destination.lastTestAt}
              reason={destination.lastTestError}
              running={pendingCheck === "test" || pendingCheck === "create"}
            />
          )
        },
      },
      ...(hasR2
        ? [
            {
              id: "recovery",
              header: t("recoveryColumn"),
              cell: ({ row }) => {
                const { destination, pendingCheck } = row.original
                return destination.provider === "cloudflare-r2" ? (
                  <CheckResult
                    status={destination.restoreCheckStatus ?? null}
                    date={destination.restoreCheckedAt ?? null}
                    running={pendingCheck === "restore"}
                  />
                ) : (
                  <span className="font-normal text-muted-foreground">
                    {t("notApplicable")}
                  </span>
                )
              },
            } satisfies ColumnDef<DestinationRow>,
          ]
        : []),
      ...(canManage
        ? [
            {
              id: "actions",
              header: () => (
                <span className="sr-only">{t("actionsColumn")}</span>
              ),
              cell: ({ row }) => (
                <DestinationActions
                  row={row.original}
                  onTest={onTest}
                  onConfirmCheck={onConfirmCheck}
                  onEdit={onEdit}
                  onDelete={onDelete}
                />
              ),
            } satisfies ColumnDef<DestinationRow>,
          ]
        : []),
    ],
    [t, hasR2, canManage, onTest, onConfirmCheck, onEdit, onDelete]
  )

  return (
    <DataTable
      columns={columns}
      rows={rows}
      paginate={false}
      className="min-w-0"
    />
  )
}

function CheckResult({
  status,
  date,
  reason,
  running,
}: {
  status: "success" | "failure" | null
  date: string | null
  reason?: string | null
  running: boolean
}): React.JSX.Element {
  const { t } = useTranslation("storage")
  const failed = status === "failure"
  return (
    <div role="status" className="max-w-64 min-w-32 space-y-1">
      <Badge
        variant={
          running || !status ? "secondary" : failed ? "destructive" : "success"
        }
      >
        {running
          ? t("testRunning")
          : failed
            ? t("testFailed")
            : status
              ? t("testSucceeded")
              : t("neverTested")}
      </Badge>
      {failed && !running && reason !== undefined ? (
        <p className="text-xs leading-4 font-normal text-destructive">
          {t(testFailureKey(reason))}
        </p>
      ) : null}
      {date && !running ? (
        <time
          dateTime={date}
          className="block text-xs leading-4 font-normal whitespace-nowrap text-muted-foreground tabular-nums"
        >
          <LocalDateTime value={date} />
        </time>
      ) : null}
    </div>
  )
}

function DestinationActions({
  row: { destination, pendingCheck, deleting },
  onTest,
  onConfirmCheck,
  onEdit,
  onDelete,
}: DestinationHandlers & { row: DestinationRow }): React.JSX.Element {
  const { t } = useTranslation("storage")
  const { name } = destination
  const busy = deleting || pendingCheck !== null
  const used = destination.usageCount > 0
  const missing = destination.lastTestError === "bucket_not_found"
  return (
    <div className="flex items-center justify-end gap-1.5">
      {missing ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          loading={pendingCheck === "create"}
          disabled={busy}
          onClick={() => onConfirmCheck(destination, "create")}
        >
          {t("createRetry")}
        </Button>
      ) : null}
      <Button
        type="button"
        size="sm"
        variant="outline"
        loading={
          pendingCheck === "test" || (pendingCheck === "create" && !missing)
        }
        disabled={busy}
        onClick={() => onTest(destination)}
        aria-label={t("testNamed", { name })}
      >
        <RiTestTubeLine aria-hidden="true" />
        {t("test")}
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            loading={deleting || pendingCheck === "restore"}
            disabled={busy}
            aria-label={t("actionsNamed", { name })}
          >
            <RiMoreLine aria-hidden="true" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-56">
          <DropdownMenuItem onSelect={() => onEdit(destination)}>
            <RiEditLine aria-hidden="true" />
            {t("editAction")}
          </DropdownMenuItem>
          {destination.provider === "cloudflare-r2" ? (
            <DropdownMenuItem
              onSelect={() => onConfirmCheck(destination, "restore")}
            >
              <RiInboxUnarchiveLine aria-hidden="true" />
              {t("r2Restore")}
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuItem
            variant="destructive"
            disabled={used}
            onSelect={() => onDelete(destination)}
          >
            <RiDeleteBinLine aria-hidden="true" />
            {t("deleteAction")}
          </DropdownMenuItem>
          {used ? (
            <p className="px-1.5 pb-1 text-xs text-muted-foreground">
              {t("deleteDisabled")}
            </p>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}
