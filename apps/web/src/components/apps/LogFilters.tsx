// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { Trans, useTranslation } from "react-i18next"
import {
  RiArrowDownLine,
  RiArrowUpLine,
  RiCloseLine,
  RiKeyboardLine,
  RiMoreLine,
  RiPauseLine,
  RiPlayLine,
  RiQuestionLine,
  RiSearchLine,
} from "@remixicon/react"
import { cn } from "@workspace/ui/lib/utils"
import { Button } from "@workspace/ui/components/button"
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@workspace/ui/components/input-group"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@workspace/ui/components/select"
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@workspace/ui/components/dropdown-menu"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "../i18n/dialog"
import type { LogLevel, RuntimeLogSource } from "../../lib/hooks/use-log-stream"

export type VolumeOption = 100 | 500 | 1000 | 5000

export const VOLUME_OPTIONS: ReadonlyArray<VolumeOption> = [
  100, 500, 1000, 5000,
]
export const HTTP_REQUEST_LIMIT = 500
const REQUEST_VOLUMES = VOLUME_OPTIONS.filter((v) => v <= HTTP_REQUEST_LIMIT)

export interface LogFiltersState {
  source: RuntimeLogSource
  volume: VolumeOption
  level: LogLevel
  statusClass: "all" | (typeof HTTP_CLASSES)[number]
  search: string
  paused: boolean
  /** Word-wrap long log lines (default true) */
  wrap: boolean
  /** Show timestamp column (default true) */
  timestamps: boolean
}

export interface LogFiltersProps {
  requestsOnly?: boolean
  state: LogFiltersState
  onChange: (next: Partial<LogFiltersState>) => void
  /** Called when the user clicks Download (raw .log). */
  onDownload: () => void
  /** Called when the user clicks Copy: copies filtered lines to clipboard. */
  onCopy?: () => void | Promise<void>
  /** Called when the user wants to jump to next/previous error line. */
  onJumpError?: (direction: "next" | "prev") => void
  /** Number of buffered lines (shown when paused) */
  bufferedCount?: number
  /** Total error / warn line counts in the current view (filtered). */
  errorCount?: number
  className?: string
  /** Imperative ref to focus the search input (e.g. via "/" shortcut). */
  searchInputRef?: React.RefObject<HTMLInputElement | null>
}

export function formatVolume(v: VolumeOption): string {
  return v >= 1000 ? `${v / 1000}k` : String(v)
}

export const LOG_SOURCES = [
  { value: "app", label: "sourceApp", description: "sourceHelpApp" },
  {
    value: "requests",
    label: "sourceRequests",
    description: "sourceHelpRequests",
  },
  { value: "all", label: "sourceAll", description: "sourceHelpAll" },
] as const

export function LogSourceSwitch({
  source,
  onChange,
}: {
  source: RuntimeLogSource
  onChange: (source: RuntimeLogSource) => void
}): React.JSX.Element {
  const { t } = useTranslation("apps")
  const group = React.useId()
  return (
    <div className="flex min-w-0 items-center gap-1">
      <fieldset className="flex min-w-0 flex-wrap gap-0.5 rounded-lg bg-muted p-0.5">
        <legend className="sr-only">{t("logs.source")}</legend>
        {LOG_SOURCES.map(({ value, label }) => (
          <label key={value} className="cursor-pointer">
            <input
              type="radio"
              name={group}
              value={value}
              checked={source === value}
              onChange={() => onChange(value)}
              className="peer sr-only"
            />
            <span className="flex h-8 items-center rounded-md px-1.5 text-xs font-medium whitespace-nowrap text-muted-foreground transition-colors peer-checked:bg-background peer-checked:text-foreground peer-checked:shadow-sm peer-focus-visible:ring-2 peer-focus-visible:ring-ring hover:text-foreground @min-[26rem]/logs:px-3 @min-[26rem]/logs:text-[13px]">
              {t(`logs.${label}`)}
            </span>
          </label>
        ))}
      </fieldset>
      <Dialog>
        <DialogTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={t("logs.sourceHelp")}
            onKeyDown={(event) => event.stopPropagation()}
          >
            <RiQuestionLine aria-hidden="true" />
          </Button>
        </DialogTrigger>
        <DialogContent
          className="max-h-[80dvh] overflow-auto font-sans sm:max-w-lg"
          aria-describedby={undefined}
          onKeyDown={(event) => event.stopPropagation()}
        >
          <DialogHeader>
            <DialogTitle>{t("logs.sourceHelpTitle")}</DialogTitle>
          </DialogHeader>
          <dl className="space-y-4 text-sm leading-relaxed">
            {LOG_SOURCES.map(({ label, description }) => (
              <div key={label}>
                <dt className="font-medium">{t(`logs.${label}`)}</dt>
                <dd className="mt-1 text-muted-foreground">
                  <Trans
                    t={t}
                    i18nKey={`logs.${description}`}
                    components={{ code: <code className="font-mono" /> }}
                  />
                </dd>
              </div>
            ))}
          </dl>
        </DialogContent>
      </Dialog>
    </div>
  )
}

const HTTP_CLASSES = ["1xx", "2xx", "3xx", "4xx", "5xx"] as const

export function LogFilters({
  requestsOnly = false,
  state,
  onChange,
  onDownload,
  onCopy,
  onJumpError,
  bufferedCount = 0,
  errorCount = 0,
  className,
  searchInputRef,
}: LogFiltersProps): React.JSX.Element {
  const { t } = useTranslation(["apps", "common"])
  const [searchDraft, setSearchDraft] = React.useState(state.search)
  const debounceRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)
  const [copied, setCopied] = React.useState(false)
  const [copying, setCopying] = React.useState(false)
  const volumeId = React.useId()
  const levelId = React.useId()

  React.useEffect(() => {
    setSearchDraft(state.search)
  }, [state.search])

  const handleSearchChange = React.useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const value = e.target.value
      setSearchDraft(value)
      if (debounceRef.current !== null) clearTimeout(debounceRef.current)
      debounceRef.current = setTimeout(() => {
        onChange({ search: value })
      }, 200)
    },
    [onChange]
  )

  const handleClearSearch = React.useCallback(() => {
    if (debounceRef.current !== null) clearTimeout(debounceRef.current)
    setSearchDraft("")
    onChange({ search: "" })
  }, [onChange])

  React.useEffect(
    () => () => {
      if (debounceRef.current !== null) clearTimeout(debounceRef.current)
    },
    []
  )

  const handleVolumeChange = React.useCallback(
    (value: string) => {
      const volume = VOLUME_OPTIONS.find((option) => String(option) === value)
      if (volume !== undefined) onChange({ volume })
    },
    [onChange]
  )

  const handleLevelChange = (value: string) => {
    if (requestsOnly) {
      onChange({ statusClass: HTTP_CLASSES.find((v) => v === value) ?? "all" })
    } else {
      onChange({ level: value as LogLevel })
    }
  }

  const handleTogglePause = React.useCallback(() => {
    onChange({ paused: !state.paused })
  }, [onChange, state.paused])

  const handleCopy = async () => {
    if (!onCopy || copying) return
    setCopying(true)
    try {
      await onCopy()
      setCopied(true)
    } finally {
      setCopying(false)
    }
  }

  return (
    <div
      className={cn(
        "flex flex-wrap items-center gap-2 border-b border-panel-border bg-panel px-4 py-2 font-sans @max-[26rem]/logs:gap-1 @max-[26rem]/logs:px-2",
        className
      )}
      role="toolbar"
      aria-label={t("logs.filters")}
    >
      <InputGroup className="h-9 min-w-0 basis-full sm:grow sm:basis-56 @max-[41rem]/logs:basis-full">
        <InputGroupAddon>
          <RiSearchLine aria-hidden="true" />
        </InputGroupAddon>
        <InputGroupInput
          ref={searchInputRef}
          type="search"
          value={searchDraft}
          onChange={handleSearchChange}
          placeholder={t(
            requestsOnly ? "logs.requestSearch" : "logs.searchPlaceholder"
          )}
          aria-label={t("logs.search")}
        />
        {searchDraft && (
          <InputGroupAddon align="inline-end">
            <InputGroupButton
              size="icon-sm"
              onClick={handleClearSearch}
              aria-label={t("logs.clearSearch")}
            >
              <RiCloseLine aria-hidden="true" />
            </InputGroupButton>
          </InputGroupAddon>
        )}
      </InputGroup>
      <div className="flex min-w-0 items-center gap-1.5">
        <label
          htmlFor={volumeId}
          className="text-xs text-muted-foreground @max-[27rem]/logs:sr-only"
        >
          {t("logs.lines")}
        </label>
        <Select
          value={String(
            requestsOnly
              ? Math.min(state.volume, HTTP_REQUEST_LIMIT)
              : state.volume
          )}
          onValueChange={handleVolumeChange}
        >
          <SelectTrigger
            id={volumeId}
            aria-label={t("logs.maxLines")}
            className="h-9 w-auto text-base md:text-sm"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {(requestsOnly ? REQUEST_VOLUMES : VOLUME_OPTIONS).map((v) => (
              <SelectItem key={v} value={String(v)}>
                {formatVolume(v)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className="flex min-w-0 items-center gap-1.5">
        <label
          htmlFor={levelId}
          className="text-xs text-muted-foreground @max-[27rem]/logs:sr-only"
        >
          {requestsOnly ? t("common:status") : t("logs.level")}
        </label>
        <Select
          value={requestsOnly ? state.statusClass : state.level}
          onValueChange={handleLevelChange}
        >
          <SelectTrigger
            id={levelId}
            aria-label={
              requestsOnly ? t("logs.statusFilter") : t("logs.levelFilter")
            }
            className="h-9 w-auto text-base md:text-sm"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">{t("logs.all")}</SelectItem>
            {requestsOnly ? (
              HTTP_CLASSES.map((code) => (
                <SelectItem key={code} value={code}>
                  {code}
                </SelectItem>
              ))
            ) : (
              <>
                <SelectItem value="debug">{t("logs.debug")}</SelectItem>
                <SelectItem value="info">{t("logs.info")}</SelectItem>
                <SelectItem value="warn">{t("logs.warn")}</SelectItem>
                <SelectItem value="error">{t("logs.error")}</SelectItem>
              </>
            )}
          </SelectContent>
        </Select>
      </div>
      {onJumpError && errorCount > 0 && (
        <div className="flex items-center">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={() => onJumpError("prev")}
            title={t("logs.prevErrorTitle")}
            aria-label={t("logs.prevError")}
          >
            <RiArrowUpLine aria-hidden="true" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={() => onJumpError("next")}
            title={t("logs.nextErrorTitle")}
            aria-label={t("logs.nextError")}
          >
            <RiArrowDownLine aria-hidden="true" />
          </Button>
        </div>
      )}
      {state.paused && bufferedCount > 0 && (
        <span className="text-xs text-muted-foreground">
          {t("logs.buffered", { count: bufferedCount })}
        </span>
      )}
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={handleTogglePause}
        aria-pressed={state.paused}
        title={state.paused ? t("logs.resumeFlush") : t("logs.pauseDisplay")}
      >
        {state.paused ? (
          <RiPlayLine aria-hidden="true" />
        ) : (
          <RiPauseLine aria-hidden="true" />
        )}
        {state.paused ? t("logs.resume") : t("logs.pause")}
      </Button>
      <Dialog>
        <DialogTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            title={t("logs.shortcuts")}
            className="@max-[47rem]/logs:size-8 @max-[47rem]/logs:px-0"
          >
            <RiKeyboardLine
              className="hidden @max-[47rem]/logs:block"
              aria-hidden="true"
            />
            <span className="@max-[47rem]/logs:sr-only">
              {t("logs.shortcuts")}
            </span>
          </Button>
        </DialogTrigger>
        <DialogContent className="max-h-[80dvh] overflow-auto font-sans">
          <DialogHeader>
            <DialogTitle>{t("logs.shortcuts")}</DialogTitle>
            <DialogDescription>{t("logs.shortcutsScope")}</DialogDescription>
          </DialogHeader>
          <dl className="grid grid-cols-[auto_1fr] items-baseline gap-x-5 gap-y-3 text-sm">
            {(
              [
                ["/", "shortcutSearch"],
                [t("logs.escapeKey"), "shortcutEscape"],
                ["P", "shortcutPause"],
                ["W", "shortcutWrap"],
                ["T", "shortcutTimestamps"],
                ["g / G", "shortcutEdges"],
                ["n / N", "shortcutErrors"],
              ] as const
            )
              .filter(([, label]) => !requestsOnly || label !== "shortcutWrap")
              .map(([keys, label]) => (
                <React.Fragment key={label}>
                  <dt>
                    <kbd className="rounded border border-panel-border bg-panel-inset px-2 py-1 font-sans">
                      {keys}
                    </kbd>
                  </dt>
                  <dd>{t(`logs.${label}`)}</dd>
                </React.Fragment>
              ))}
          </dl>
        </DialogContent>
      </Dialog>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={t("logs.options")}
          >
            <RiMoreLine aria-hidden="true" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-64 font-sans">
          {!requestsOnly && (
            <DropdownMenuCheckboxItem
              checked={state.wrap}
              onCheckedChange={(wrap) => onChange({ wrap })}
            >
              {t("logs.wrapTitle")}
            </DropdownMenuCheckboxItem>
          )}
          <DropdownMenuCheckboxItem
            checked={state.timestamps}
            onCheckedChange={(timestamps) => onChange({ timestamps })}
          >
            {t("logs.timestampsTitle")}
          </DropdownMenuCheckboxItem>
          <DropdownMenuSeparator />
          {onCopy && (
            <DropdownMenuItem
              asChild
              onSelect={(event) => {
                event.preventDefault()
                void handleCopy()
              }}
            >
              <Button
                type="button"
                variant="ghost"
                loading={copying}
                className="w-full justify-start"
              >
                {copied ? t("logs.copied") : t("logs.copyLogs")}
              </Button>
            </DropdownMenuItem>
          )}
          <DropdownMenuItem onSelect={onDownload}>
            {t("logs.downloadLogs")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}

const PREFS_KEY = "ploydok:logs:prefs"

interface PersistedPrefs {
  source?: RuntimeLogSource
  wrap?: boolean
  timestamps?: boolean
  volume?: VolumeOption
}

function loadPrefs(): PersistedPrefs {
  if (typeof window === "undefined") return {}
  try {
    const raw = window.localStorage.getItem(PREFS_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as PersistedPrefs | null
    return parsed && typeof parsed === "object" ? parsed : {}
  } catch {
    return {}
  }
}

function savePrefs(prefs: PersistedPrefs): void {
  if (typeof window === "undefined") return
  try {
    window.localStorage.setItem(PREFS_KEY, JSON.stringify(prefs))
  } catch {
    /* storage unavailable */
  }
}

export function useLogFilters(
  defaults?: Partial<LogFiltersState>
): [LogFiltersState, (next: Partial<LogFiltersState>) => void] {
  const [state, setState] = React.useState<LogFiltersState>(() => {
    const persisted = loadPrefs()
    return {
      source:
        persisted.source === "requests" || persisted.source === "all"
          ? persisted.source
          : "app",
      volume: persisted.volume ?? 100,
      level: "all",
      statusClass: "all",
      search: "",
      paused: false,
      wrap: persisted.wrap ?? true,
      timestamps: persisted.timestamps ?? true,
      ...defaults,
    }
  })

  const onChange = React.useCallback((next: Partial<LogFiltersState>) => {
    setState((prev) => {
      const merged = { ...prev, ...next }
      // Persist UI prefs only: search/level/paused are session-scoped
      if (
        "source" in next ||
        "wrap" in next ||
        "timestamps" in next ||
        "volume" in next
      ) {
        savePrefs({
          source: merged.source,
          wrap: merged.wrap,
          timestamps: merged.timestamps,
          volume: merged.volume,
        })
      }
      return merged
    })
  }, [])

  return [state, onChange]
}
