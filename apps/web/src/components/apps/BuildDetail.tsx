// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { useTranslation } from "react-i18next"
import { Link } from "@tanstack/react-router"
import { toast } from "sonner"
import {
  RiArrowLeftLine,
  RiCheckLine,
  RiCloseCircleLine,
  RiDownloadLine,
  RiErrorWarningLine,
  RiFileCopyLine,
  RiGitCommitLine,
  RiHistoryLine,
  RiLoader4Line,
} from "@remixicon/react"
import { Button } from "@workspace/ui/components/button"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@workspace/ui/components/alert-dialog"
import { Skeleton } from "@workspace/ui/components/skeleton"
import { cn } from "@workspace/ui/lib/utils"
import { copyToClipboard, notifyCopyFailed } from "../../lib/clipboard"
import { useCancelBuild, useRollbackApp } from "../../lib/apps-mutations"
import { usePendingAction } from "../../lib/hooks/use-pending-action"
import { LocalDateTime } from "../../lib/time-zone"
import { BuildLogViewer } from "./BuildLogViewer"
import {
  BUILD_STATUS_CLASS,
  BUILD_STATUS_KEY,
  IN_PROGRESS_STATUSES,
  LiveDurationCell,
  formatBuildTriggerSource,
} from "./DeploymentsTable"
import type { Build } from "@ploydok/shared"

function CommitChip({
  sha,
  message,
}: {
  sha: string
  message?: string | null
}): React.JSX.Element {
  const { t } = useTranslation("apps")
  const [copied, setCopied] = React.useState(false)
  const handleCopy = async () => {
    try {
      await copyToClipboard(sha)
      setCopied(true)
      setTimeout(() => setCopied(false), 1200)
    } catch {
      notifyCopyFailed()
    }
  }

  return (
    <span className="inline-flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
      <button
        type="button"
        onClick={() => void handleCopy()}
        aria-label={t("deployments.copyCommit", { sha: sha.slice(0, 7) })}
        className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 font-mono text-foreground transition-colors hover:bg-muted"
      >
        <RiGitCommitLine className="size-3.5" aria-hidden="true" />
        {sha.slice(0, 7)}
        {copied ? (
          <RiCheckLine className="size-3.5 text-emerald-500" aria-hidden="true" />
        ) : (
          <RiFileCopyLine className="size-3.5 opacity-60" aria-hidden="true" />
        )}
      </button>
      {message ? (
        <span className="min-w-0 truncate" title={message}>
          {message}
        </span>
      ) : null}
    </span>
  )
}

interface ConfirmActionProps {
  label: string
  icon: React.ReactNode
  loading: boolean
  confirmTitle: string
  confirmBody: string
  dismissLabel: string
  onConfirm: () => void
}

// The pending state lives on the trigger: the confirm button unmounts with the
// dialog on click, so a spinner there would never be seen.
function ConfirmAction({
  label,
  icon,
  loading,
  confirmTitle,
  confirmBody,
  dismissLabel,
  onConfirm,
}: ConfirmActionProps): React.JSX.Element {
  const [open, setOpen] = React.useState(false)
  return (
    <>
      <Button
        size="sm"
        variant="outline"
        loading={loading}
        onClick={() => setOpen(true)}
      >
        {icon}
        {label}
      </Button>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{confirmTitle}</AlertDialogTitle>
            <AlertDialogDescription>{confirmBody}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{dismissLabel}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                setOpen(false)
                onConfirm()
              }}
            >
              {label}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

export interface BuildDetailProps {
  appId: string
  buildId: string
  /** Absent while the list loads, or when the build is older than the list. */
  build: Build | undefined
  /** True until the builds list has answered once. */
  isLoading: boolean
  /** The application's deployments tab. */
  backHref: string
  appName?: string
}

export function BuildDetail({
  appId,
  buildId,
  build,
  isLoading,
  backHref,
  appName,
}: BuildDetailProps): React.JSX.Element {
  const { t } = useTranslation(["apps", "common"])
  const cancel = useCancelBuild(appId)
  const rollback = useRollbackApp(appId)

  const download = usePendingAction(async () => {
    const resp = await fetch(
      `/api/apps/${appId}/logs?buildId=${encodeURIComponent(buildId)}`
    )
    if (!resp.ok) throw new Error(resp.statusText)
    const objectUrl = URL.createObjectURL(await resp.blob())
    const a = document.createElement("a")
    a.href = objectUrl
    a.download = `build-${buildId.slice(0, 8)}.log`
    a.click()
    URL.revokeObjectURL(objectUrl)
  })

  const shortId = buildId.slice(0, 8)
  const inProgress = build ? IN_PROGRESS_STATUSES.has(build.status) : false
  const canRollback =
    build?.status === "succeeded" || build?.status === "succeeded_with_warning"
  const failure =
    build?.status === "failed" && build.errorMessage
      ? { title: t("deployments.buildFailed"), message: build.errorMessage }
      : build?.status === "succeeded_with_warning" && build.postDeployError
        ? {
            title: t("deployments.postDeployFailed"),
            message: build.postDeployError,
          }
        : null
  const failed = build?.status === "failed"

  return (
    <div className="w-full space-y-4 px-4 py-6 md:px-8 md:py-8">
      <Link
        to={backHref}
        className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground"
      >
        <RiArrowLeftLine className="size-4" aria-hidden="true" />
        {t("deployments.backToList")}
      </Link>

      <header className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex min-w-0 flex-col gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <h2 className="text-base font-semibold text-foreground">
              {t("deployments.buildTitle", { id: shortId })}
            </h2>
            {build ? (
              <span
                role="status"
                className={cn(
                  "inline-flex w-fit items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-medium",
                  BUILD_STATUS_CLASS[build.status]
                )}
              >
                {inProgress ? (
                  <RiLoader4Line
                    className="size-3 animate-spin"
                    aria-hidden="true"
                  />
                ) : null}
                {t(BUILD_STATUS_KEY[build.status])}
              </span>
            ) : isLoading ? (
              <Skeleton className="h-5 w-20 rounded-full" />
            ) : null}
          </div>

          {build ? (
            <dl className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
              {build.commitSha ? (
                <div className="flex min-w-0 max-w-full items-center">
                  <dt className="sr-only">{t("deployments.commit")}</dt>
                  <dd className="min-w-0">
                    <CommitChip
                      sha={build.commitSha}
                      message={build.commitMessage ?? null}
                    />
                  </dd>
                </div>
              ) : null}
              <div className="flex items-center gap-1">
                <dt>{t("deployments.duration")}</dt>
                <dd className="tabular-nums">
                  <LiveDurationCell
                    startedAt={build.startedAt}
                    finishedAt={build.finishedAt}
                    inProgress={inProgress}
                  />
                </dd>
              </div>
              {build.startedAt ? (
                <div className="flex items-center gap-1">
                  <dt>{t("deployments.started")}</dt>
                  <dd>
                    <LocalDateTime value={build.startedAt} />
                  </dd>
                </div>
              ) : null}
              <div className="flex items-center gap-1">
                <dt>{t("deployments.triggeredBy")}</dt>
                <dd>
                  {formatBuildTriggerSource(build.source)}
                  {build.requestedByName ? ` (${build.requestedByName})` : ""}
                </dd>
              </div>
            </dl>
          ) : isLoading ? (
            <Skeleton className="h-4 w-64" />
          ) : (
            <p className="text-xs text-muted-foreground">
              {t("deployments.olderBuildHint")}
            </p>
          )}
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {build && inProgress ? (
            <ConfirmAction
              label={t("deployments.cancelDeployment")}
              icon={<RiCloseCircleLine aria-hidden="true" />}
              loading={cancel.isPending}
              confirmTitle={t("deployments.cancelConfirm")}
              confirmBody={t("deployments.cancelBody", { id: shortId })}
              dismissLabel={t("deployments.keepRunning")}
              onConfirm={() => cancel.mutate({ buildId })}
            />
          ) : null}
          {build && canRollback ? (
            <ConfirmAction
              label={t("deployments.rollbackToThis")}
              icon={<RiHistoryLine aria-hidden="true" />}
              loading={rollback.isPending}
              confirmTitle={t("deployments.rollbackConfirm")}
              confirmBody={t("deployments.rollbackBody", {
                id: shortId,
                commit: build.commitSha
                  ? ` (${build.commitSha.slice(0, 7)})`
                  : "",
              })}
              dismissLabel={t("common:cancel")}
              onConfirm={() => rollback.mutate({ buildId })}
            />
          ) : null}
          <Button
            size="sm"
            variant="outline"
            loading={download.pending}
            onClick={() =>
              void download
                .run()
                .catch(() => toast.error(t("deployments.downloadFailed")))
            }
          >
            <RiDownloadLine aria-hidden="true" />
            {t("deployments.downloadLogs")}
          </Button>
        </div>
      </header>

      {failure ? (
        <div
          role="alert"
          className={cn(
            "rounded-lg border p-4",
            failed
              ? "border-destructive/25 bg-destructive/10"
              : "border-amber-500/30 bg-amber-50 dark:bg-amber-500/10"
          )}
        >
          <div className="flex items-start gap-3">
            <RiErrorWarningLine
              className={cn(
                "mt-0.5 size-4 shrink-0",
                failed
                  ? "text-destructive"
                  : "text-amber-600 dark:text-amber-300"
              )}
              aria-hidden="true"
            />
            <div className="min-w-0 flex-1">
              <p
                className={cn(
                  "text-sm font-semibold",
                  failed
                    ? "text-destructive"
                    : "text-amber-700 dark:text-amber-200"
                )}
              >
                {failure.title}
              </p>
              <pre className="mt-2 max-h-36 overflow-auto rounded-md bg-background p-3 font-mono text-xs break-words whitespace-pre-wrap text-foreground">
                {failure.message}
              </pre>
            </div>
          </div>
        </div>
      ) : null}

      {isLoading && !build ? (
        <Skeleton className="h-96 rounded-lg" />
      ) : (
        <BuildLogViewer
          appId={appId}
          buildId={buildId}
          archiveOnly={build ? !inProgress : false}
          appName={appName}
        />
      )}
    </div>
  )
}
