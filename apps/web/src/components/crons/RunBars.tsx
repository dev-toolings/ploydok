// SPDX-License-Identifier: AGPL-3.0-only
import { useTranslation } from "react-i18next"
import { cn } from "@workspace/ui/lib/utils"
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@workspace/ui/components/tooltip"
import { formatSeconds, runSeconds } from "../../lib/scheduled-jobs"
import { useDateFormat } from "../../lib/time-zone"
import type * as React from "react"
import type {
  ScheduledJobRunStatus,
  ScheduledJobRunSummary,
} from "@ploydok/shared"

const STRIP_SIZE = 20

const BAR_CLASS: Record<ScheduledJobRunStatus, string> = {
  succeeded: "bg-emerald-500",
  failed: "bg-red-500",
  timeout: "bg-red-500",
  missed: "bg-amber-500",
  running: "bg-blue-500",
}

function isFailure(run: ScheduledJobRunSummary): boolean {
  return run.status !== "succeeded" && run.status !== "running"
}

function RunTooltip({
  run,
  children,
}: {
  run: ScheduledJobRunSummary
  children: React.ReactNode
}): React.JSX.Element {
  const { t, i18n } = useTranslation("crons")
  const format = useDateFormat()
  const seconds = runSeconds(run)
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent>
        {[
          t(`status.${run.status}`),
          format.dateTime(run.scheduled_for ?? run.started_at),
          seconds === null ? null : formatSeconds(seconds, i18n.language),
        ]
          .filter(Boolean)
          .join(" · ")}
      </TooltipContent>
    </Tooltip>
  )
}

/** The last runs as coloured bars, oldest on the left, padded to 20 slots. */
export function RunStrip({
  runs,
  name,
}: {
  /** Newest first. */
  runs: Array<ScheduledJobRunSummary>
  name: string
}): React.JSX.Element {
  const { t } = useTranslation("crons")
  const recent = runs.slice(0, STRIP_SIZE).reverse()
  if (recent.length === 0) {
    return (
      <span className="text-xs text-muted-foreground">
        {t("list.noRecentRuns")}
      </span>
    )
  }
  return (
    <TooltipProvider>
      <span
        role="img"
        aria-label={t("list.recentRunsLabel", {
          name,
          count: recent.length,
          failed: recent.filter(isFailure).length,
        })}
        className="flex h-6 items-end gap-0.5"
      >
        {Array.from({ length: STRIP_SIZE - recent.length }, (_, index) => (
          <span
            key={`empty-${index}`}
            className="h-2 w-1.5 rounded-xs bg-muted"
          />
        ))}
        {recent.map((run) => (
          <RunTooltip key={run.id} run={run}>
            <span
              className={cn(
                "w-1.5 rounded-xs",
                isFailure(run) ? "h-6" : "h-4 opacity-70",
                BAR_CLASS[run.status]
              )}
            />
          </RunTooltip>
        ))}
      </span>
    </TooltipProvider>
  )
}

/** One bar per run with a duration, oldest on the left. */
export function DurationChart({
  runs,
}: {
  /** Newest first. */
  runs: Array<ScheduledJobRunSummary>
}): React.JSX.Element {
  const { t, i18n } = useTranslation("crons")
  const points = runs
    .flatMap((run) => {
      const seconds = runSeconds(run)
      return seconds === null ? [] : [{ run, seconds }]
    })
    .reverse()
  if (points.length < 4) {
    return (
      <p className="text-sm text-muted-foreground">
        {t("detail.notEnoughDurations")}
      </p>
    )
  }
  const longest = Math.max(...points.map((point) => point.seconds))
  const caption = t("detail.durationCaption", {
    count: points.length,
    longest: formatSeconds(longest, i18n.language),
  })
  return (
    <TooltipProvider>
      <figure className="flex flex-col gap-2">
        <div
          role="img"
          aria-label={caption}
          className="flex h-32 items-end gap-0.5 border-b border-border"
        >
          {points.map(({ run, seconds }) => (
            <RunTooltip key={run.id} run={run}>
              <span className="flex h-full max-w-6 min-w-0 flex-1 items-end">
                <span
                  className={cn("w-full rounded-t-xs", BAR_CLASS[run.status])}
                  style={{
                    height: `${longest > 0 ? Math.max(3, (seconds / longest) * 100) : 3}%`,
                  }}
                />
              </span>
            </RunTooltip>
          ))}
        </div>
        <figcaption className="text-xs text-muted-foreground">
          {caption}
        </figcaption>
      </figure>
    </TooltipProvider>
  )
}
