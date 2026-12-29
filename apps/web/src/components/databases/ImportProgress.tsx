// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import { useTranslation } from "react-i18next"
import {
  RiCheckboxCircleFill,
  RiDatabase2Line,
  RiErrorWarningFill,
  RiLoader4Line,
} from "@remixicon/react"
import { Button } from "@workspace/ui/components/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../i18n/dialog"
import { SecondFactorRequiredError, apiFetch } from "../../lib/api"
import { useEventsSubscription } from "../../lib/events-provider"
import { usePageVisible } from "../../lib/hooks/use-stream-visibility"
import type { useRestoreBackup } from "../../lib/backups"
import type { Database } from "../../lib/databases"

interface Transfer {
  bytes: number
  totalBytes: number | null
}

interface RestoreEvent extends Transfer {
  databaseId: string
  backupId: string
  phase: "preparing" | "transferring" | "applying"
}

interface PostgresActivity extends Transfer {
  copies: number
  rows: number
  indexes: number
  blocks: number
  totalBlocks: number | null
}

function formatSize(bytes: number, language: string) {
  const scale = bytes >= 1e9 ? 3 : bytes >= 1e6 ? 2 : bytes >= 1e3 ? 1 : 0
  return new Intl.NumberFormat(language, {
    style: "unit",
    unit: ["byte", "kilobyte", "megabyte", "gigabyte"][scale],
    maximumFractionDigits: 1,
  }).format(bytes / 1000 ** scale)
}

export function ImportProgress({
  database,
  restore,
}: {
  database: Database
  restore: ReturnType<typeof useRestoreBackup>
}) {
  const { t, i18n } = useTranslation("databases")
  const visible = usePageVisible()
  const [open, setOpen] = React.useState(false)
  const [transfer, setTransfer] = React.useState<RestoreEvent>()
  const [last, setLast] = React.useState<PostgresActivity>()
  const hidden = React.useRef(false)
  const native = !restore.isIdle
  const canObserve =
    database.kind === "postgres" && database.status === "running"
  const activity = useQuery({
    queryKey: ["database-import", database.id],
    queryFn: () =>
      apiFetch<PostgresActivity>(`/databases/${database.id}/import-progress`),
    enabled: canObserve && !native && visible,
    refetchInterval: open ? 2_000 : 12_000,
    retry: false,
    gcTime: 0,
  })

  // Only the launching user receives these transient events. Completion
  // comes from the authenticated restore response, never from a byte count.
  useEventsSubscription<{ data?: RestoreEvent }>(
    "database.restore.progress",
    ({ data }) => {
      if (
        restore.isPending &&
        data?.databaseId === database.id &&
        data.backupId === restore.variables.backupId
      )
        setTransfer(data)
    }
  )
  React.useEffect(() => {
    if (native) {
      setOpen(true)
      setLast(undefined)
    } else {
      setTransfer(undefined)
    }
  }, [native, restore.submittedAt])

  const sample = activity.data
  const copying = Boolean(sample?.copies)
  const indexing = Boolean(sample?.indexes)
  React.useEffect(() => {
    if (native || !canObserve || !visible || activity.isError || !sample) return
    if (sample.copies || sample.indexes) {
      // Index maintenance alone must not interrupt someone reading logs.
      if (sample.copies && !hidden.current) setOpen(true)
      if (sample.copies || open) setLast(sample)
    } else if (!open) {
      hidden.current = false
      setLast(undefined)
    }
  }, [sample, native, canObserve, visible, activity.isError, open])

  if (!native && !canObserve && !open) return null

  const unavailable = !canObserve || activity.isError
  const phase = native
    ? restore.isSuccess
      ? "done"
      : restore.isError
        ? "failed"
        : (transfer?.phase ?? "preparing")
    : unavailable
      ? "unavailable"
      : copying
        ? "copying"
        : indexing
          ? "indexing"
          : last
            ? "ended"
            : "waiting"
  const busy =
    restore.isPending || (!native && !unavailable && (copying || indexing))
  const error = phase === "failed" || phase === "unavailable"
  const metrics = native ? transfer : last
  const progress =
    phase === "indexing"
      ? last?.totalBlocks
        ? last.blocks / last.totalBlocks
        : null
      : (phase === "transferring" || phase === "copying") && metrics?.totalBytes
        ? metrics.bytes / metrics.totalBytes
        : null
  const percent =
    progress === null ? null : Math.min(100, Math.floor(progress * 100))
  const message = t(`progress.${phase}`)

  function toggle(next: boolean) {
    setOpen(next)
    if (next) return
    if (native) {
      if (!restore.isPending) restore.reset()
    } else {
      hidden.current = copying || indexing
    }
  }

  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => toggle(true)}
      >
        <RiDatabase2Line aria-hidden="true" />
        {busy || native ? message : t("progress.watch")}
      </Button>
      <Dialog open={open} onOpenChange={toggle}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 pr-6">
              <RiDatabase2Line
                className="size-5 shrink-0 text-primary"
                aria-hidden="true"
              />
              {t(native ? "progress.restore" : "progress.import")}
            </DialogTitle>
            <DialogDescription className="break-all">
              {database.name}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3 rounded-lg border bg-muted/30 p-4">
            <div className="flex items-center gap-2 font-medium" role="status">
              {error ? (
                <RiErrorWarningFill
                  className="size-4 text-destructive"
                  aria-hidden="true"
                />
              ) : phase === "done" ? (
                <RiCheckboxCircleFill
                  className="size-4 text-emerald-600"
                  aria-hidden="true"
                />
              ) : busy ? (
                <RiLoader4Line
                  className="size-4 text-primary motion-safe:animate-spin"
                  aria-hidden="true"
                />
              ) : null}
              {message}
              {percent !== null && (
                <span className="ml-auto tabular-nums">{percent}%</span>
              )}
            </div>
            {busy && (
              <div
                role="progressbar"
                className="h-1.5 overflow-hidden rounded-full bg-muted"
                aria-label={message}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={percent ?? undefined}
              >
                {percent === null ? (
                  <div className="h-full bg-linear-to-r from-primary/10 via-primary to-primary/10 bg-[length:200%_100%] motion-safe:animate-[skeleton-shimmer_1.8s_ease-in-out_infinite]" />
                ) : (
                  <div
                    className="h-full rounded-full bg-primary motion-safe:transition-[width]"
                    style={{ width: `${percent}%` }}
                  />
                )}
              </div>
            )}
            {metrics && (
              <dl className="grid grid-cols-[1fr_auto] gap-x-3 gap-y-2 text-sm tabular-nums">
                {!native && last?.indexes && !last.copies ? (
                  <>
                    <dt className="text-muted-foreground">
                      {t("progress.blocks")}
                    </dt>
                    <dd>
                      {last.blocks.toLocaleString(i18n.language)}
                      {last.totalBlocks
                        ? " / " + last.totalBlocks.toLocaleString(i18n.language)
                        : null}
                    </dd>
                  </>
                ) : (
                  <>
                    <dt className="text-muted-foreground">
                      {t("progress.bytes")}
                    </dt>
                    <dd>
                      {formatSize(metrics.bytes, i18n.language)}
                      {metrics.totalBytes
                        ? " / " + formatSize(metrics.totalBytes, i18n.language)
                        : null}
                    </dd>
                    {!native && last && (
                      <>
                        <dt className="text-muted-foreground">
                          {t("progress.rows")}
                        </dt>
                        <dd>{last.rows.toLocaleString(i18n.language)}</dd>
                      </>
                    )}
                  </>
                )}
              </dl>
            )}
          </div>
          <p
            className="text-sm text-muted-foreground"
            role={error ? "alert" : undefined}
          >
            {native
              ? restore.isError
                ? restore.error instanceof SecondFactorRequiredError
                  ? restore.error.message
                  : t("progress.unconfirmed")
                : restore.isSuccess
                  ? t("progress.verified")
                  : t("progress.restoreHint")
              : unavailable
                ? t("progress.unavailableHint")
                : phase === "ended"
                  ? t("progress.endedHint")
                  : t("progress.watchHint")}
          </p>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => toggle(false)}
            >
              {busy ? t("common:hide") : t("common:close")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
