// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { Link } from "@tanstack/react-router"
import {
  RiArrowRightLine,
  RiCheckLine,
  RiCodeSSlashLine,
  RiExternalLinkLine,
  RiFileCopyLine,
  RiFilter3Line,
  RiLock2Line,
  RiShieldCheckLine,
} from "@remixicon/react"
import { Badge } from "@workspace/ui/components/badge"
import { Button } from "@workspace/ui/components/button"
import { Skeleton } from "@workspace/ui/components/skeleton"
import { useTranslation } from "react-i18next"
import { copyToClipboard, notifyCopyFailed } from "../../lib/clipboard"
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "../i18n/sheet"
import { AUDIT_SYSTEM_ACTOR } from "../../lib/audit"
import {
  formatExactTimestamp,
  getAuditActionLabel,
  getAuditTargetTypeLabel,
  getAuditTargetUrl,
} from "./audit-format"
import type { AuditEvent, AuditOutcome } from "@ploydok/shared"

interface AuditEventDetailSheetProps {
  orgSlug: string
  event: AuditEvent | null
  eventId?: number
  isLoading?: boolean
  notFound?: boolean
  open: boolean
  onOpenChange: (open: boolean) => void
  onFilterByActor: (userId: string) => void
  onFilterByTarget: (targetType: string, targetId: string) => void
}

function outcomeBadgeVariant(
  outcome: AuditOutcome
): "success" | "destructive" | "warning" {
  switch (outcome) {
    case "failed":
      return "destructive"
    case "denied":
      return "warning"
    default:
      return "success"
  }
}

function formatMetadataValue(value: unknown): string {
  if (value === null) return "null"
  if (value === undefined) return "—"
  if (typeof value === "string") return value
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value)
  }
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

export function AuditEventDetailSheet({
  orgSlug,
  event,
  eventId,
  isLoading = false,
  notFound = false,
  open,
  onOpenChange,
  onFilterByActor,
  onFilterByTarget,
}: AuditEventDetailSheetProps): React.JSX.Element {
  const { t, i18n } = useTranslation("workspace")
  const [showRawJson, setShowRawJson] = React.useState(false)
  const [copied, setCopied] = React.useState(false)

  React.useEffect(() => {
    setShowRawJson(false)
    setCopied(false)
  }, [event?.id])

  const handleCopyJson = React.useCallback(async () => {
    if (!event) return
    const payload = JSON.stringify(event, null, 2)
    try {
      await copyToClipboard(payload)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1800)
    } catch {
      notifyCopyFailed()
    }
  }, [event])

  if (!event) {
    return (
      <Sheet open={open} onOpenChange={onOpenChange}>
        <SheetContent className="w-full overflow-y-auto sm:max-w-xl">
          {isLoading ? (
            <>
              <SheetHeader className="space-y-2 pb-4">
                <SheetTitle className="text-base leading-snug">
                  {t("audit.detail.loadingTitle")}
                </SheetTitle>
                {eventId !== undefined ? (
                  <SheetDescription className="font-mono text-xs">
                    {t("audit.detail.loadingDescription", { id: eventId })}
                  </SheetDescription>
                ) : null}
              </SheetHeader>
              <div className="space-y-4 px-4 pb-6">
                <div className="grid grid-cols-1 gap-3 rounded-xl border border-border bg-panel-inset p-4 sm:grid-cols-2">
                  <Skeleton className="h-9 w-full" />
                  <Skeleton className="h-9 w-full" />
                  <Skeleton className="h-9 w-full" />
                  <Skeleton className="h-9 w-full" />
                  <Skeleton className="h-12 w-full sm:col-span-2" />
                  <Skeleton className="h-12 w-full sm:col-span-2" />
                </div>
                <Skeleton className="h-24 w-full rounded-xl" />
              </div>
            </>
          ) : notFound ? (
            <>
              <SheetHeader className="space-y-2 pb-4">
                <SheetTitle className="text-base leading-snug">
                  {t("audit.detail.notFoundTitle")}
                </SheetTitle>
                {eventId !== undefined ? (
                  <SheetDescription className="font-mono text-xs">
                    #{eventId}
                  </SheetDescription>
                ) : null}
              </SheetHeader>
              <div className="space-y-4 px-4 pb-6">
                <p className="rounded-xl border border-border bg-panel-inset p-4 text-sm text-muted-foreground">
                  {t("audit.detail.notFoundDescription")}
                </p>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => onOpenChange(false)}
                >
                  {t("common:close")}
                </Button>
              </div>
            </>
          ) : null}
        </SheetContent>
      </Sheet>
    )
  }

  const isSystem = event.actor === null && !event.user_id
  const actorSummary = isSystem
    ? t("audit.actors.system")
    : event.actor?.name || event.actor?.email || event.user_id || "—"
  const actionLabel = getAuditActionLabel(event.action, t)
  const targetTypeLabel = getAuditTargetTypeLabel(
    event.target?.type ?? event.target_type,
    t
  )
  const targetUrl = getAuditTargetUrl(
    orgSlug,
    event.target,
    event.target_type,
    event.target_id
  )
  const targetDeleted = Boolean(event.target && !event.target.exists)
  const targetSummary =
    event.target?.name ??
    (targetDeleted ? t("audit.deletedResource") : event.target_id)

  const exact = formatExactTimestamp(event.created_at, i18n.language)
  const metadata = event.parsed_metadata ?? {}
  const metadataEntries = Object.entries(metadata)

  const hasEncryptedPayload = "enc" in metadata && "nonce" in metadata
  const hasBeforeAfter = "before" in metadata && "after" in metadata
  const hasDigestTransition =
    "old_digest" in metadata && "new_digest" in metadata

  const rawJsonString = JSON.stringify(event, null, 2)

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-xl">
        <SheetHeader className="space-y-2 pb-4">
          <div className="flex flex-wrap items-center gap-2 pr-8">
            <Badge variant={outcomeBadgeVariant(event.outcome)}>
              {t(`audit.outcomes.${event.outcome}`)}
            </Badge>
            {event.signed ? (
              <Badge variant="outline" className="gap-1">
                <RiShieldCheckLine className="size-3" />
                {t("audit.integrity.signed")}
              </Badge>
            ) : event.hash ? (
              <Badge variant="outline" className="gap-1">
                <RiShieldCheckLine className="size-3" />
                {t("audit.integrity.hashChained")}
              </Badge>
            ) : null}
          </div>
          <SheetTitle className="text-base leading-snug">
            {t("audit.detail.summary", {
              actor: actorSummary,
              action: actionLabel,
              target: targetSummary,
            })}
          </SheetTitle>
          <SheetDescription className="font-mono text-xs">
            {event.action}
          </SheetDescription>
        </SheetHeader>

        <div className="space-y-6 px-4 pb-6">
          {/* Structured inspection grid */}
          <dl className="grid grid-cols-1 gap-3 rounded-xl border border-border bg-panel-inset p-4 text-sm sm:grid-cols-2">
            <div>
              <dt className="text-xs font-medium text-muted-foreground">
                {t("audit.detail.eventId")}
              </dt>
              <dd className="mt-0.5 font-mono text-xs text-foreground">
                #{event.id}
              </dd>
            </div>

            <div>
              <dt className="text-xs font-medium text-muted-foreground">
                {t("audit.detail.action")}
              </dt>
              <dd className="mt-0.5 space-y-0.5">
                <div className="text-sm font-medium text-foreground">
                  {actionLabel}
                </div>
                <div className="font-mono text-xs text-muted-foreground">
                  {event.action}
                </div>
              </dd>
            </div>

            <div>
              <dt className="text-xs font-medium text-muted-foreground">
                {t("audit.detail.timestampLocal")}
              </dt>
              <dd className="mt-0.5 text-xs text-foreground">
                {exact.local}
              </dd>
            </div>

            <div>
              <dt className="text-xs font-medium text-muted-foreground">
                {t("audit.detail.timestampUtc")}
              </dt>
              <dd className="mt-0.5 font-mono text-xs text-foreground">
                {exact.utc}
              </dd>
            </div>

            {/* Actor */}
            <div className="sm:col-span-2 border-t border-border pt-3">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0 space-y-0.5">
                  <dt className="text-xs font-medium text-muted-foreground">
                    {t("audit.detail.actor")}
                  </dt>
                  <dd className="text-sm font-medium text-foreground">
                    {isSystem ? (
                      <Badge variant="secondary">
                        {t("audit.actors.system")}
                      </Badge>
                    ) : event.actor ? (
                      <div className="space-y-0.5">
                        <div>{event.actor.name || event.actor.email}</div>
                        {event.actor.name ? (
                          <div className="text-xs font-normal text-muted-foreground">
                            {event.actor.email}
                          </div>
                        ) : null}
                      </div>
                    ) : (
                      <span>{t("audit.detail.unknownActor")}</span>
                    )}
                  </dd>
                  {event.user_id ? (
                    <div className="font-mono text-xs text-muted-foreground">
                      {event.user_id}
                    </div>
                  ) : null}
                </div>
                <Button
                  variant="outline"
                  size="xs"
                  onClick={() => {
                    onFilterByActor(event.user_id ?? AUDIT_SYSTEM_ACTOR)
                  }}
                >
                  <RiFilter3Line className="size-3.5" />
                  {t("audit.detail.filterByActor")}
                </Button>
              </div>
            </div>

            {/* Target */}
            <div className="sm:col-span-2 border-t border-border pt-3">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0 space-y-1">
                  <dt className="text-xs font-medium text-muted-foreground">
                    {t("audit.detail.target")}
                  </dt>
                  <dd className="flex flex-wrap items-center gap-1.5">
                    <Badge variant="outline">{targetTypeLabel}</Badge>
                    {targetUrl ? (
                      <Link
                        to={targetUrl}
                        className="inline-flex items-center gap-1 text-sm font-medium text-primary underline-offset-4 hover:underline"
                      >
                        <span>{event.target?.name ?? event.target_id}</span>
                        <RiExternalLinkLine className="size-3.5" />
                      </Link>
                    ) : targetDeleted ? (
                      <span className="text-xs italic text-muted-foreground">
                        {t("audit.deletedResource")}
                      </span>
                    ) : (
                      <span className="text-sm font-medium text-foreground">
                        {event.target?.name ?? event.target_id}
                      </span>
                    )}
                  </dd>
                  <div className="break-all font-mono text-xs text-muted-foreground">
                    {event.target_id}
                  </div>
                </div>
                <Button
                  variant="outline"
                  size="xs"
                  onClick={() => {
                    onFilterByTarget(
                      event.target?.type ?? event.target_type,
                      event.target_id
                    )
                  }}
                >
                  <RiFilter3Line className="size-3.5" />
                  {t("audit.detail.filterByTarget")}
                </Button>
              </div>
            </div>
          </dl>

          {/* Metadata section */}
          <section className="space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                {t("audit.detail.metadata")}
              </h3>
              {hasEncryptedPayload ? (
                <Badge variant="secondary" className="gap-1">
                  <RiLock2Line className="size-3" />
                  {t("audit.detail.encryptedPayload")}
                </Badge>
              ) : null}
            </div>

            {hasEncryptedPayload ? (
              <p className="rounded-lg border border-border bg-panel-inset px-3 py-2 text-xs text-muted-foreground">
                {t("audit.detail.encryptedPayloadHint")}
              </p>
            ) : null}

            {hasBeforeAfter ? (
              <TransitionHighlight
                label={t("audit.detail.transitionChange")}
                beforeValue={formatMetadataValue(metadata["before"])}
                afterValue={formatMetadataValue(metadata["after"])}
              />
            ) : null}

            {hasDigestTransition ? (
              <TransitionHighlight
                label={t("audit.detail.transitionDigest")}
                beforeValue={formatMetadataValue(metadata["old_digest"])}
                afterValue={formatMetadataValue(metadata["new_digest"])}
              />
            ) : null}

            {metadataEntries.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                {t("audit.detail.noMetadata")}
              </p>
            ) : (
              <dl className="divide-y divide-border rounded-xl border border-border">
                {metadataEntries.map(([key, value]) => (
                  <div
                    key={key}
                    className="grid grid-cols-1 gap-1 px-3 py-2 sm:grid-cols-[140px_1fr] sm:gap-3"
                  >
                    <dt className="truncate font-mono text-xs text-muted-foreground">
                      {key}
                    </dt>
                    <dd className="break-all font-mono text-xs text-foreground">
                      {formatMetadataValue(value)}
                    </dd>
                  </div>
                ))}
              </dl>
            )}
          </section>

          {/* Integrity hashes */}
          {event.hash || event.prev_hash ? (
            <details className="rounded-xl border border-border bg-panel-inset px-3.5 py-2.5">
              <summary className="cursor-pointer text-xs font-semibold uppercase tracking-wide text-muted-foreground select-none">
                {t("audit.detail.integrity")}
              </summary>
              <dl className="mt-3 space-y-2 text-xs">
                {event.hash ? (
                  <div>
                    <dt className="text-muted-foreground">
                      {t("audit.detail.hash")}
                    </dt>
                    <dd className="mt-0.5 break-all font-mono text-foreground">
                      {event.hash}
                    </dd>
                  </div>
                ) : null}
                {event.prev_hash ? (
                  <div>
                    <dt className="text-muted-foreground">
                      {t("audit.detail.prevHash")}
                    </dt>
                    <dd className="mt-0.5 break-all font-mono text-foreground">
                      {event.prev_hash}
                    </dd>
                  </div>
                ) : null}
              </dl>
            </details>
          ) : null}

          {/* Raw JSON toggle + Copy */}
          <div className="space-y-2 border-t border-border pt-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Button
                variant="outline"
                size="sm"
                onClick={() => setShowRawJson((prev) => !prev)}
              >
                <RiCodeSSlashLine className="size-4" />
                {showRawJson
                  ? t("audit.detail.hideRawJson")
                  : t("audit.detail.showRawJson")}
              </Button>
              <Button variant="outline" size="sm" onClick={() => void handleCopyJson()}>
                {copied ? (
                  <RiCheckLine className="size-4" />
                ) : (
                  <RiFileCopyLine className="size-4" />
                )}
                {copied ? t("common:copied") : t("audit.detail.copyJson")}
              </Button>
            </div>
            {showRawJson ? (
              <pre className="max-h-72 overflow-auto rounded-lg border border-border bg-panel-inset p-3 font-mono text-xs text-foreground">
                {rawJsonString}
              </pre>
            ) : null}
          </div>
        </div>
      </SheetContent>
    </Sheet>
  )
}

function TransitionHighlight({
  label,
  beforeValue,
  afterValue,
}: {
  label: string
  beforeValue: string
  afterValue: string
}): React.JSX.Element {
  return (
    <div className="rounded-lg border border-border bg-panel-inset p-3 text-xs">
      <p className="mb-1.5 font-medium text-muted-foreground">{label}</p>
      <div className="flex flex-wrap items-center gap-2 font-mono">
        <span className="rounded bg-neg-100 px-1.5 py-0.5 break-all text-neg-700 dark:bg-[#4d0218]/60 dark:text-[#ff637e]">
          {beforeValue}
        </span>
        <RiArrowRightLine className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="rounded bg-pos-100 px-1.5 py-0.5 break-all text-pos-700 dark:bg-[#192e03]/60 dark:text-[#9ae600]">
          {afterValue}
        </span>
      </div>
    </div>
  )
}
