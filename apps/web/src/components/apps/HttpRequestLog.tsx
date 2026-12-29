// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import {
  RiArrowDownSLine,
  RiCheckLine,
  RiCloseLine,
  RiFileCopyLine,
  RiFilterLine,
} from "@remixicon/react"
import { useTranslation } from "react-i18next"
import { Button } from "@workspace/ui/components/button"
import { cn } from "@workspace/ui/lib/utils"
import { copyToClipboard, notifyCopyFailed } from "../../lib/clipboard"
import { formatBytes } from "../../lib/container-files"
import { lineLevel } from "../../lib/hooks/use-log-stream"
import { HighlightedText, formatTimestamp } from "./LogLine"
import type { LogLine } from "../../lib/hooks/use-log-stream"

// Shared widths keep the labels and rows aligned inside the scrollable pane.
const columns = {
  row: "flex w-full items-center gap-0.5 px-1.5 text-left whitespace-nowrap @min-[25rem]/logs:gap-1 @min-[25rem]/logs:px-2 @min-[32rem]/logs:gap-3 @min-[32rem]/logs:px-4",
  time: "hidden w-[3.75rem] shrink-0 truncate @min-[22rem]/logs:block @min-[32rem]/logs:w-[5.75rem]",
  method: "w-[3.25rem] shrink-0 truncate @min-[32rem]/logs:w-16",
  path: "min-w-0 flex-1 truncate",
  status: "w-10 shrink-0 text-center @min-[32rem]/logs:w-14",
  duration: "w-16 shrink-0 truncate text-right @min-[32rem]/logs:w-24",
  size: "hidden w-20 shrink-0 truncate text-right @min-[42rem]/logs:block",
  toggle: "size-3.5 shrink-0",
}

export function RequestHeader({ timestamps }: { timestamps: boolean }) {
  const { t } = useTranslation(["apps", "common"])
  return (
    <div
      className={cn(
        columns.row,
        "sticky top-0 z-10 h-8 border-b border-panel-border bg-panel font-sans font-medium text-muted-foreground"
      )}
      aria-hidden="true"
    >
      {timestamps && <span className={columns.time}>{t("logs.time")}</span>}
      <span className={columns.method}>{t("deployments.method")}</span>
      <span className={columns.path}>{t("logs.path")}</span>
      <span className={columns.status}>{t("common:status")}</span>
      <span className={columns.duration}>{t("deployments.duration")}</span>
      <span className={columns.size}>{t("logs.size")}</span>
      <span className={columns.toggle} />
    </div>
  )
}

export const RequestRow = React.memo(function RequestRow({
  line,
  search,
  timestamps,
  selected,
  detailsId,
  onSelect,
}: {
  line: LogLine
  search: string
  timestamps: boolean
  selected: boolean
  detailsId: string
  onSelect: (line: LogLine) => void
}) {
  const request = line.request
  if (!request) return null
  const time = line.t === undefined ? "" : formatTimestamp(line.t)
  const { method, path, status, durationMs, size } = request
  return (
    <button
      type="button"
      data-line-id={line.id}
      data-level={lineLevel(line)}
      aria-expanded={selected}
      aria-controls={selected ? detailsId : undefined}
      onClick={(event) => {
        onSelect(line)
        if (!selected && event.detail === 0) {
          requestAnimationFrame(() =>
            document.getElementById(detailsId)?.focus({ preventScroll: true })
          )
        }
      }}
      className={cn(
        columns.row,
        "h-9 cursor-pointer border-b border-panel-border/50 font-mono text-foreground tabular-nums hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none focus-visible:ring-inset aria-expanded:bg-blue-500/10 dark:hover:bg-white/5"
      )}
    >
      {timestamps && (
        <span
          className={cn(columns.time, "text-muted-foreground")}
          title={time}
        >
          {time.slice(0, 8)}
          <span className="hidden @min-[32rem]/logs:inline">
            {time.slice(8)}
          </span>
        </span>
      )}
      <span className={cn(columns.method, "font-semibold")} title={method}>
        <HighlightedText text={method} query={search} />
      </span>
      <span className={columns.path} title={path}>
        <HighlightedText text={path} query={search} />
      </span>
      <span className={columns.status}>
        <span
          className={cn(
            "inline-block rounded px-1.5 py-0.5 font-sans font-semibold",
            status >= 500
              ? "bg-red-500/10 text-red-700 dark:text-red-300"
              : status >= 400
                ? "bg-amber-500/10 text-amber-800 dark:text-amber-300"
                : status >= 300
                  ? "bg-sky-500/10 text-sky-700 dark:text-sky-300"
                  : "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
          )}
        >
          {status}
        </span>
      </span>
      <span className={columns.duration}>{durationMs} ms</span>
      <span className={cn(columns.size, "text-muted-foreground")}>
        {formatBytes(size)}
      </span>
      <RiArrowDownSLine
        aria-hidden="true"
        className={cn(
          columns.toggle,
          "text-muted-foreground",
          selected && "rotate-180"
        )}
      />
    </button>
  )
})

export function RequestDetails({
  id,
  line,
  search,
  onFilter,
  onClose,
}: {
  id: string
  line: LogLine
  search: string
  onFilter: (requestId: string) => void
  onClose: () => void
}) {
  const { t } = useTranslation(["apps", "common"])
  const [copying, setCopying] = React.useState(false)
  const [copied, setCopied] = React.useState(false)
  if (!line.request) return null
  const { method, path, host, status, durationMs, size, requestId } =
    line.request
  const copyId = async () => {
    setCopying(true)
    try {
      await copyToClipboard(requestId)
      setCopied(true)
    } catch {
      notifyCopyFailed()
    } finally {
      setCopying(false)
    }
  }

  return (
    <section
      id={id}
      tabIndex={-1}
      aria-label={t("logs.requestDetails")}
      className="max-h-[45%] shrink-0 overflow-auto border-t border-panel-border bg-panel px-3 py-2 text-xs @min-[32rem]/logs:px-4"
    >
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="font-mono font-medium break-all">
            <HighlightedText text={`${method} ${path}`} query={search} />
          </div>
          <div className="flex flex-wrap gap-x-3 gap-y-1 text-muted-foreground tabular-nums">
            {line.t !== undefined && <span>{formatTimestamp(line.t)}</span>}
            <span>HTTP {status}</span>
            <span>{durationMs} ms</span>
            <span>{size} B</span>
          </div>
        </div>
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          aria-label={t("common:close")}
          onClick={onClose}
        >
          <RiCloseLine aria-hidden="true" />
        </Button>
      </div>
      <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-1">
        <dt className="text-muted-foreground">{t("logs.host")}</dt>
        <dd className="font-mono break-all">
          <HighlightedText text={host} query={search} />
        </dd>
        {requestId && (
          <>
            <dt className="text-muted-foreground">{t("logs.requestId")}</dt>
            <dd className="flex flex-wrap items-center gap-x-1.5">
              <code className="font-mono break-all">
                <HighlightedText text={requestId} query={search} />
              </code>
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                loading={copying}
                aria-label={copied ? t("logs.copied") : t("logs.copyRequestId")}
                title={copied ? t("logs.copied") : t("logs.copyRequestId")}
                onClick={copyId}
              >
                {copied ? (
                  <RiCheckLine aria-hidden="true" />
                ) : (
                  <RiFileCopyLine aria-hidden="true" />
                )}
              </Button>
              <Button
                type="button"
                size="xs"
                variant="outline"
                aria-label={t("logs.filterRequestId", { id: requestId })}
                onClick={() => onFilter(requestId)}
              >
                <RiFilterLine aria-hidden="true" />
                {t("logs.filterId")}
              </Button>
            </dd>
          </>
        )}
      </dl>
    </section>
  )
}
