// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { useTranslation } from "react-i18next"
import { Button } from "@workspace/ui/components/button"
import { TableFrame } from "@workspace/ui/components/table-frame"
import { listDeliveries } from "../../lib/webhooks"
import { DecisionBadge } from "./DecisionBadge"
import { DeliveryDetailsDialog } from "./DeliveryDetailsDialog"
import type { WebhookDelivery } from "../../lib/webhooks"

// ---------------------------------------------------------------------------
// Relative time helper
// ---------------------------------------------------------------------------

function relativeTime(isoDate: string, locale: string | undefined): string {
  const seconds = Math.round((new Date(isoDate).getTime() - Date.now()) / 1000)
  if (Number.isNaN(seconds)) return ""
  const formatter = new Intl.RelativeTimeFormat(locale, { numeric: "auto" })
  const units = [
    ["day", 86_400],
    ["hour", 3_600],
    ["minute", 60],
  ] as const
  for (const [unit, size] of units) {
    if (Math.abs(seconds) >= size)
      return formatter.format(Math.round(seconds / size), unit)
  }
  return formatter.format(seconds, "second")
}

function safeIso(isoDate: string | null | undefined): string {
  if (!isoDate) return ""
  const d = new Date(isoDate)
  return Number.isNaN(d.getTime()) ? "" : d.toISOString()
}

// ---------------------------------------------------------------------------
// Branch extraction
// ---------------------------------------------------------------------------

function refToBranch(ref: string): string {
  if (ref.startsWith("refs/heads/")) return ref.slice("refs/heads/".length)
  if (ref.startsWith("refs/tags/")) return ref.slice("refs/tags/".length)
  return ref
}

// ---------------------------------------------------------------------------
// WebhookDeliveriesTable
// ---------------------------------------------------------------------------

interface WebhookDeliveriesTableProps {
  appId: string
}

export function WebhookDeliveriesTable({
  appId,
}: WebhookDeliveriesTableProps): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const [deliveries, setDeliveries] = React.useState<Array<WebhookDelivery>>([])
  const [nextCursor, setNextCursor] = React.useState<string | undefined>(
    undefined
  )
  const [loading, setLoading] = React.useState(true)
  const [loadingMore, setLoadingMore] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [selected, setSelected] = React.useState<WebhookDelivery | null>(null)
  const [dialogOpen, setDialogOpen] = React.useState(false)

  React.useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    listDeliveries(appId)
      .then((page) => {
        if (cancelled) return
        setDeliveries(page.deliveries)
        setNextCursor(page.nextCursor)
      })
      .catch((err: unknown) => {
        if (cancelled) return
        setError(
          err instanceof Error
            ? err.message
            : t("workspace:deliveries.loadFailed")
        )
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [appId])

  const handleLoadMore = async (): Promise<void> => {
    if (!nextCursor) return
    setLoadingMore(true)
    try {
      const page = await listDeliveries(appId, nextCursor)
      setDeliveries((prev) => [...prev, ...page.deliveries])
      setNextCursor(page.nextCursor)
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : t("workspace:deliveries.loadMoreFailed")
      )
    } finally {
      setLoadingMore(false)
    }
  }

  const handleOpenDelivery = (delivery: WebhookDelivery): void => {
    setSelected(delivery)
    setDialogOpen(true)
  }

  const handleDeliveryReplayed = (_newDeliveryId: string): void => {
    // Refresh deliveries list to show the new replay entry
    setLoading(true)
    setError(null)
    listDeliveries(appId)
      .then((page) => {
        setDeliveries(page.deliveries)
        setNextCursor(page.nextCursor)
      })
      .catch((err: unknown) => {
        setError(
          err instanceof Error
            ? err.message
            : t("workspace:deliveries.reloadFailed")
        )
      })
      .finally(() => setLoading(false))
  }

  if (loading) {
    return (
      <div
        className="space-y-2"
        aria-busy="true"
        aria-label={t("workspace:deliveries.loading")}
      >
        {[...Array<null>(5)].map((_, i) => (
          <div key={i} className="h-10 skeleton-surface rounded-md" />
        ))}
      </div>
    )
  }

  if (error) {
    return (
      <p className="text-sm text-destructive" role="alert">
        {error}
      </p>
    )
  }

  if (deliveries.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center py-12 text-center">
        <div className="mb-3 flex h-10 w-10 items-center justify-center rounded-full bg-muted">
          <svg
            aria-hidden="true"
            className="h-5 w-5 text-muted-foreground"
            fill="none"
            stroke="currentColor"
            viewBox="0 0 24 24"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={1.5}
              d="M13.828 10.172a4 4 0 00-5.656 0l-4 4a4 4 0 105.656 5.656l1.102-1.101m-.758-4.899a4 4 0 005.656 0l4-4a4 4 0 00-5.656-5.656l-1.1 1.1"
            />
          </svg>
        </div>
        <p className="text-sm font-medium">{t("workspace:deliveries.empty")}</p>
        <p className="mt-1 max-w-sm text-xs text-muted-foreground">
          {t("workspace:deliveries.emptyHint")}
        </p>
      </div>
    )
  }

  return (
    <>
      <TableFrame>
        <table className="w-full text-sm">
          <thead>
            <tr>
              <th
                scope="col"
                className="px-3 py-2.5 text-left font-medium text-muted-foreground"
              >
                {t("workspace:deliveries.time")}
              </th>
              <th
                scope="col"
                className="px-3 py-2.5 text-left font-medium text-muted-foreground"
              >
                {t("workspace:deliveries.event")}
              </th>
              <th
                scope="col"
                className="px-3 py-2.5 text-left font-medium text-muted-foreground"
              >
                {t("workspace:deliveries.branch")}
              </th>
              <th
                scope="col"
                className="px-3 py-2.5 text-left font-medium text-muted-foreground"
              >
                {t("workspace:deliveries.commit")}
              </th>
              <th
                scope="col"
                className="px-3 py-2.5 text-left font-medium text-muted-foreground"
              >
                {t("workspace:deliveries.decision")}
              </th>
              <th scope="col" className="px-3 py-2">
                <span className="sr-only">{t("common:actions")}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {deliveries.map((d) => (
              <tr
                key={d.id}
                className="border-b border-[#ebebeb] transition-colors last:border-0 hover:bg-muted/50 dark:border-neutral-800"
              >
                <td className="px-3 py-2 whitespace-nowrap text-muted-foreground">
                  <time dateTime={d.receivedAt} title={safeIso(d.receivedAt)}>
                    {relativeTime(d.receivedAt, i18n.resolvedLanguage)}
                  </time>
                </td>
                <td className="px-3 py-2 font-mono whitespace-nowrap">
                  {d.event}
                </td>
                <td className="max-w-[280px] truncate px-3 py-2">
                  {d.ref ? (
                    refToBranch(d.ref)
                  ) : (
                    <span className="text-muted-foreground italic">—</span>
                  )}
                </td>
                <td className="px-3 py-2">
                  {d.commitSha ? (
                    <span className="font-mono">{d.commitSha.slice(0, 7)}</span>
                  ) : null}
                  {d.commitMessage && (
                    <span className="ml-1.5 inline-block max-w-[280px] truncate align-bottom text-muted-foreground">
                      {d.commitMessage.split("\n")[0]}
                    </span>
                  )}
                  {!d.commitSha && !d.commitMessage && (
                    <span className="text-muted-foreground italic">—</span>
                  )}
                </td>
                <td className="px-3 py-2">
                  <DecisionBadge
                    decision={d.decision}
                    reason={d.decisionReason}
                  />
                </td>
                <td className="px-3 py-2 text-right">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={t("workspace:deliveries.showDetails")}
                    onClick={() => handleOpenDelivery(d)}
                    className="text-muted-foreground"
                  >
                    •••
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </TableFrame>

      {nextCursor && (
        <div className="mt-3 flex justify-center">
          <Button
            size="sm"
            variant="outline"
            onClick={() => void handleLoadMore()}
            loading={loadingMore}
          >
            {t("workspace:deliveries.loadMore")}
          </Button>
        </div>
      )}

      <DeliveryDetailsDialog
        delivery={selected}
        appId={appId}
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        onDeliveryReplayed={handleDeliveryReplayed}
      />
    </>
  )
}
