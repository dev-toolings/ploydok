// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import {
  RiCloseLine,
  RiInformationLine,
  RiSearchLine,
} from "@remixicon/react"
import { Alert, AlertDescription, AlertTitle } from "@workspace/ui/components/alert"
import { Button } from "@workspace/ui/components/button"
import { Input } from "@workspace/ui/components/input"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@workspace/ui/components/select"
import { useTranslation } from "react-i18next"
import {
  AUDIT_SYSTEM_ACTOR,
  DEFAULT_AUDIT_RANGE,
  isRangeBeyondRetention,
} from "../../lib/audit"
import {
  KNOWN_ACTION_PREFIXES,
  KNOWN_TARGET_TYPES,
  getAuditActionPrefixLabel,
  getAuditTargetTypeLabel,
} from "./audit-format"
import type { AuditFacets, AuditOutcome } from "@ploydok/shared"
import type { AuditFilterParams, AuditRangePreset } from "../../lib/audit"

const ALL = "__all__"

interface AuditFilterBarProps {
  filters: AuditFilterParams
  facets: AuditFacets | undefined
  shownCount: number
  totalCount: number
  retentionDays: number
  isLoading: boolean
  onChange: (changes: Partial<AuditFilterParams>) => void
  onReset: () => void
}

const RANGE_OPTIONS: ReadonlyArray<AuditRangePreset> = [
  "24h",
  "7d",
  "30d",
  "90d",
  "all",
]

const OUTCOME_OPTIONS: ReadonlyArray<AuditOutcome> = [
  "success",
  "failed",
  "denied",
]

export function normalizeActionPrefix(prefix: string): string {
  const trimmed = prefix.trim()
  if (!trimmed) return ""
  return trimmed.endsWith(".") ? trimmed : `${trimmed}.`
}

export function mergeOptions(
  known: ReadonlyArray<string>,
  dynamic: ReadonlyArray<string> | undefined,
  normalize?: (value: string) => string
): Array<string> {
  const norm = normalize ?? ((v: string) => v)
  const normalizedKnown: Array<string> = []
  const seen = new Set<string>()
  for (const item of known) {
    const value = norm(item)
    if (value && !seen.has(value)) {
      seen.add(value)
      normalizedKnown.push(value)
    }
  }
  const extras: Array<string> = []
  for (const item of dynamic ?? []) {
    const value = norm(item)
    if (value && !seen.has(value)) {
      seen.add(value)
      extras.push(value)
    }
  }
  extras.sort((a, b) => a.localeCompare(b))
  return [...normalizedKnown, ...extras]
}

export function AuditFilterBar({
  filters,
  facets,
  shownCount,
  totalCount,
  retentionDays,
  isLoading,
  onChange,
  onReset,
}: AuditFilterBarProps): React.JSX.Element {
  const { t } = useTranslation("workspace")
  const [searchInput, setSearchInput] = React.useState(filters.q ?? "")
  const lastSentQRef = React.useRef(filters.q ?? "")
  const effectiveRange = filters.range ?? DEFAULT_AUDIT_RANGE

  React.useEffect(() => {
    const nextQ = filters.q ?? ""
    if (nextQ !== lastSentQRef.current) {
      lastSentQRef.current = nextQ
      setSearchInput(nextQ)
    }
  }, [filters.q])

  React.useEffect(() => {
    const trimmed = searchInput.trim()
    const current = (filters.q ?? "").trim()
    if (trimmed === current) return
    const timer = window.setTimeout(() => {
      lastSentQRef.current = trimmed
      onChange({ q: trimmed || undefined })
    }, 250)
    return () => window.clearTimeout(timer)
  }, [searchInput, filters.q, onChange])

  const actionPrefixes = React.useMemo(
    () =>
      mergeOptions(
        KNOWN_ACTION_PREFIXES,
        facets?.actionPrefixes,
        normalizeActionPrefix
      ),
    [facets?.actionPrefixes]
  )
  const targetTypes = React.useMemo(
    () => mergeOptions(KNOWN_TARGET_TYPES, facets?.targetTypes),
    [facets?.targetTypes]
  )

  const actorOptions = facets?.actors ?? []
  const selectedActorKnown =
    !filters.userId ||
    filters.userId === AUDIT_SYSTEM_ACTOR ||
    actorOptions.some((actor) => actor.id === filters.userId)

  const actorLabelFor = (userId: string): string => {
    if (userId === AUDIT_SYSTEM_ACTOR) return t("audit.actors.system")
    const found = actorOptions.find((a) => a.id === userId)
    if (found) return found.name ? `${found.name} (${found.email})` : found.email
    return userId
  }

  const activeChips: Array<{
    key: string
    label: string
    onRemove: () => void
  }> = []

  if (filters.q) {
    activeChips.push({
      key: "q",
      label: t("audit.chips.search", { value: filters.q }),
      onRemove: () => {
        lastSentQRef.current = ""
        setSearchInput("")
        onChange({ q: undefined })
      },
    })
  }
  if (filters.range && filters.range !== DEFAULT_AUDIT_RANGE) {
    activeChips.push({
      key: "range",
      label: t("audit.chips.range", {
        value: t(`audit.ranges.${filters.range}`),
      }),
      onRemove: () => onChange({ range: undefined }),
    })
  }
  if (filters.userId) {
    activeChips.push({
      key: "userId",
      label: t("audit.chips.actor", { value: actorLabelFor(filters.userId) }),
      onRemove: () => onChange({ userId: undefined }),
    })
  }
  if (filters.actionPrefix) {
    activeChips.push({
      key: "actionPrefix",
      label: t("audit.chips.action", {
        value: getAuditActionPrefixLabel(filters.actionPrefix, t),
      }),
      onRemove: () => onChange({ actionPrefix: undefined }),
    })
  }
  if (filters.targetType) {
    activeChips.push({
      key: "targetType",
      label: t("audit.chips.target", {
        value: getAuditTargetTypeLabel(filters.targetType, t),
      }),
      onRemove: () => onChange({ targetType: undefined }),
    })
  }
  if (filters.outcome) {
    activeChips.push({
      key: "outcome",
      label: t("audit.chips.outcome", {
        value: t(`audit.outcomes.${filters.outcome}`),
      }),
      onRemove: () => onChange({ outcome: undefined }),
    })
  }

  const showRetentionBanner = isRangeBeyondRetention(
    effectiveRange,
    retentionDays
  )

  return (
    <div className="space-y-3">
      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6">
        <div className="relative sm:col-span-2 lg:col-span-3 xl:col-span-2">
          <RiSearchLine className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={searchInput}
            onChange={(event) => setSearchInput(event.target.value)}
            className="pr-8 pl-8"
            placeholder={t("audit.searchPlaceholder")}
            aria-label={t("audit.searchLabel")}
          />
          {searchInput ? (
            <button
              type="button"
              onClick={() => {
                lastSentQRef.current = ""
                setSearchInput("")
                onChange({ q: undefined })
              }}
              aria-label={t("audit.clearSearch")}
              className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-0.5 text-muted-foreground transition-colors hover:text-foreground"
            >
              <RiCloseLine className="size-4" />
            </button>
          ) : null}
        </div>

        <Select
          value={effectiveRange}
          onValueChange={(value) =>
            onChange({
              range:
                value === DEFAULT_AUDIT_RANGE
                  ? undefined
                  : (value as AuditRangePreset),
            })
          }
        >
          <SelectTrigger aria-label={t("audit.rangeLabel")}>
            <SelectValue placeholder={t("audit.rangeLabel")} />
          </SelectTrigger>
          <SelectContent>
            {RANGE_OPTIONS.map((preset) => (
              <SelectItem key={preset} value={preset}>
                {t(`audit.ranges.${preset}`)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <Select
          value={filters.userId ?? ALL}
          onValueChange={(value) =>
            onChange({ userId: value === ALL ? undefined : value })
          }
        >
          <SelectTrigger aria-label={t("audit.actorLabel")}>
            <SelectValue placeholder={t("audit.allActors")} />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>{t("audit.allActors")}</SelectItem>
            <SelectItem value={AUDIT_SYSTEM_ACTOR}>
              {t("audit.actors.system")}
            </SelectItem>
            {actorOptions.map((actor) => (
              <SelectItem key={actor.id} value={actor.id}>
                {actor.name ? `${actor.name} (${actor.email})` : actor.email}
              </SelectItem>
            ))}
            {!selectedActorKnown && filters.userId ? (
              <SelectItem value={filters.userId}>{filters.userId}</SelectItem>
            ) : null}
          </SelectContent>
        </Select>

        <Select
          value={filters.actionPrefix ?? ALL}
          onValueChange={(value) =>
            onChange({ actionPrefix: value === ALL ? undefined : value })
          }
        >
          <SelectTrigger aria-label={t("audit.action")}>
            <SelectValue placeholder={t("audit.allActions")} />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>{t("audit.allActions")}</SelectItem>
            {actionPrefixes.map((prefix) => (
              <SelectItem key={prefix} value={prefix}>
                {getAuditActionPrefixLabel(prefix, t)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <div className="grid grid-cols-2 gap-2 sm:col-span-2 lg:col-span-3 xl:col-span-1 xl:grid-cols-2">
          <Select
            value={filters.targetType ?? ALL}
            onValueChange={(value) =>
              onChange({ targetType: value === ALL ? undefined : value })
            }
          >
            <SelectTrigger aria-label={t("audit.type")}>
              <SelectValue placeholder={t("audit.allTypes")} />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>{t("audit.allTypes")}</SelectItem>
              {targetTypes.map((type) => (
                <SelectItem key={type} value={type}>
                  {getAuditTargetTypeLabel(type, t)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <Select
            value={filters.outcome ?? ALL}
            onValueChange={(value) =>
              onChange({
                outcome: value === ALL ? undefined : (value as AuditOutcome),
              })
            }
          >
            <SelectTrigger aria-label={t("audit.outcomeLabel")}>
              <SelectValue placeholder={t("audit.allOutcomes")} />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>{t("audit.allOutcomes")}</SelectItem>
              {OUTCOME_OPTIONS.map((outcome) => (
                <SelectItem key={outcome} value={outcome}>
                  {t(`audit.outcomes.${outcome}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <div className="flex flex-wrap items-center gap-1.5">
          {activeChips.map((chip) => (
            <button
              key={chip.key}
              type="button"
              onClick={chip.onRemove}
              className="inline-flex items-center gap-1 rounded-md border border-border bg-panel-inset px-2 py-0.5 text-xs font-medium text-foreground transition-colors hover:bg-muted"
            >
              <span>{chip.label}</span>
              <RiCloseLine className="size-3.5 text-muted-foreground" />
            </button>
          ))}
          {activeChips.length > 0 ? (
            <Button
              variant="ghost"
              size="xs"
              onClick={() => {
                lastSentQRef.current = ""
                setSearchInput("")
                onReset()
              }}
            >
              {t("audit.reset")}
            </Button>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2 tabular-nums">
          {!isLoading ? (
            <span>
              {t("audit.showingCount", {
                shown: shownCount,
                total: totalCount,
              })}
            </span>
          ) : null}
          <span aria-hidden="true">·</span>
          <span>{t("audit.retentionNote", { days: retentionDays })}</span>
        </div>
      </div>

      {showRetentionBanner ? (
        <Alert className="border-amber-500/30 bg-amber-500/5 text-foreground">
          <RiInformationLine className="size-4 text-amber-600 dark:text-amber-400" />
          <AlertTitle className="text-xs font-medium">
            {t("audit.retentionWarningTitle", { days: retentionDays })}
          </AlertTitle>
          <AlertDescription className="text-xs">
            {t("audit.retentionWarningBody", { days: retentionDays })}
          </AlertDescription>
        </Alert>
      ) : null}
    </div>
  )
}
