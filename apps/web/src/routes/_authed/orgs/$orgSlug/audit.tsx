// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { useState } from "react"
import { createFileRoute } from "@tanstack/react-router"
import { Button } from "@workspace/ui/components/button"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@workspace/ui/components/select"
import { useTranslation } from "react-i18next"
import { createPageHead } from "../../../../lib/page-metadata"
import { ShellPage, ShellPanel } from "../../../../components/layout/AppShell"
import { useCurrentOrganization } from "../../../../lib/organizations"
import { ApiError } from "../../../../lib/api"
import { useAuditEvents } from "../../../../lib/audit"
import i18n from "../../../../lib/i18n"
import type { AuditEvent } from "@ploydok/shared"

export const Route = createFileRoute("/_authed/orgs/$orgSlug/audit")({
  head: createPageHead("audit"),
  component: AuditPage,
})

const ALL = "all"

function AuditPage(): React.JSX.Element {
  const { t } = useTranslation("workspace")
  const organization = useCurrentOrganization()
  const [actionPrefix, setActionPrefix] = useState<string>(ALL)
  const [targetType, setTargetType] = useState<string>(ALL)
  const [cursor, setCursor] = useState<number | undefined>()

  const filtersDirty =
    actionPrefix !== ALL || targetType !== ALL || cursor !== undefined

  const query = useAuditEvents(organization?.id, {
    cursor,
    actionPrefix: actionPrefix === ALL ? undefined : actionPrefix,
    targetType: targetType === ALL ? undefined : targetType,
  })

  return (
    <ShellPage
      title={t("audit.title")}
      eyebrow={t("eyebrow")}
      description={t("audit.description")}
      actions={
        <Button
          variant="outline"
          size="sm"
          disabled={!filtersDirty}
          onClick={() => {
            setActionPrefix(ALL)
            setTargetType(ALL)
            setCursor(undefined)
          }}
        >
          {t("audit.reset")}
        </Button>
      }
    >
      <ShellPanel
        title={t("audit.events")}
        description={t("audit.eventsHint")}
        action={
          <div className="flex flex-wrap gap-2">
            <Select value={actionPrefix} onValueChange={setActionPrefix}>
              <SelectTrigger className="h-9 w-44">
                <SelectValue placeholder={t("audit.action")} />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL}>{t("audit.allActions")}</SelectItem>
                <SelectItem value="app.">{t("audit.applications")}</SelectItem>
                <SelectItem value="secret.">{t("audit.secrets")}</SelectItem>
                <SelectItem value="webhook.">{t("audit.webhooks")}</SelectItem>
              </SelectContent>
            </Select>
            <Select value={targetType} onValueChange={setTargetType}>
              <SelectTrigger className="h-9 w-44">
                <SelectValue placeholder={t("audit.type")} />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL}>{t("audit.allTypes")}</SelectItem>
                <SelectItem value="app">{t("audit.application")}</SelectItem>
                <SelectItem value="secret">{t("audit.secret")}</SelectItem>
                <SelectItem value="webhook">{t("audit.webhook")}</SelectItem>
              </SelectContent>
            </Select>
          </div>
        }
      >
        {!organization || query.isLoading ? (
          <AuditTimelineSkeleton />
        ) : query.isError ? (
          <AuditLoadError
            error={query.error}
            retrying={query.isFetching}
            onRetry={() => void query.refetch()}
          />
        ) : query.data && query.data.events.length > 0 ? (
          <div className="space-y-3">
            <div className="space-y-2">
              {query.data.events.map((event) => (
                <AuditEventRow key={event.id} event={event} />
              ))}
            </div>
            {query.data.nextCursor !== null &&
            query.data.nextCursor !== undefined ? (
              <Button
                variant="outline"
                className="w-full"
                onClick={() => setCursor(query.data?.nextCursor ?? undefined)}
              >
                {t("audit.loadMore")}
              </Button>
            ) : null}
          </div>
        ) : (
          <AuditEmpty />
        )}
      </ShellPanel>
    </ShellPage>
  )
}

function AuditLoadError({
  error,
  retrying,
  onRetry,
}: {
  error: Error
  retrying: boolean
  onRetry: () => void
}): React.JSX.Element {
  const { t } = useTranslation("workspace")
  // The API reserves the audit log to owners: retrying cannot help.
  const forbidden = error instanceof ApiError && error.status === 403
  return (
    <div
      role="alert"
      className="rounded-xl border border-destructive/25 bg-destructive/5 px-4 py-5"
    >
      <p className="text-sm font-medium text-destructive">
        {forbidden ? t("audit.ownerOnly") : t("audit.loadError")}
      </p>
      {forbidden ? null : (
        <Button
          variant="outline"
          size="sm"
          className="mt-3"
          onClick={onRetry}
          loading={retrying}
        >
          {t("common:retry")}
        </Button>
      )}
    </div>
  )
}

function AuditEmpty(): React.JSX.Element {
  const { t } = useTranslation("workspace")
  return (
    <div className="rounded-md border border-dashed border-panel-border bg-panel-inset px-6 py-12 text-center">
      <p className="text-sm font-semibold text-foreground">{t("audit.empty")}</p>
      <p className="mt-2 text-sm leading-6 text-muted-foreground">
        {t("audit.emptyHint")}
      </p>
    </div>
  )
}

function AuditEventRow({ event }: { event: AuditEvent }): React.JSX.Element {
  const relativeTime = getRelativeTime(event.created_at)
  const actionColor = getActionColor(event.action)

  return (
    <div className="flex items-center justify-between gap-4 rounded-[10px] bg-panel-inset px-4 py-3 shadow-[0_1px_1px_0_#0000000d] dark:shadow-[0_1px_1px_0_#00000024]">
      <div className="flex min-w-0 items-center gap-3">
        <span
          className={`shrink-0 rounded-full px-2.5 py-1 text-xs font-medium ${actionColor}`}
        >
          {event.action}
        </span>
        <div className="min-w-0 text-sm">
          <p className="truncate font-medium text-foreground">
            {event.target_type} {event.target_id}
          </p>
          {event.user_id ? (
            <p className="truncate text-xs text-muted-foreground">
              {i18n.t("workspace:audit.byUser", { userId: event.user_id })}
            </p>
          ) : null}
        </div>
      </div>
      <span className="shrink-0 text-xs text-muted-foreground">
        {relativeTime}
      </span>
    </div>
  )
}

function AuditTimelineSkeleton(): React.JSX.Element {
  return (
    <div className="space-y-2">
      {Array.from({ length: 6 }).map((_, index) => (
        <div
          key={index}
          className="flex items-center justify-between gap-4 rounded-[10px] bg-panel-inset px-4 py-3 shadow-[0_1px_1px_0_#0000000d] dark:shadow-[0_1px_1px_0_#00000024]"
        >
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <div className="h-5 w-20 skeleton-surface rounded-full" />
            <div className="min-w-0 flex-1 space-y-2">
              <div className="h-3 w-48 skeleton-surface rounded" />
              <div className="h-3 w-32 skeleton-surface rounded" />
            </div>
          </div>
          <div className="h-3 w-16 skeleton-surface rounded" />
        </div>
      ))}
    </div>
  )
}

function getActionColor(action: string | undefined): string {
  if (!action) return "bg-muted text-muted-foreground"
  if (action.includes("created"))
    return "bg-pos-100 dark:bg-[#192e03]/60 text-pos-700 dark:text-[#9ae600]"
  if (action.includes("deleted")) return "bg-neg-100 dark:bg-[#4d0218]/60 text-neg-700 dark:text-[#ff637e]"
  if (action.includes("updated"))
    return "bg-brand-100 dark:bg-[#162456]/60 text-brand-700 dark:text-[#51a2ff]"
  return "bg-muted text-muted-foreground"
}

function getRelativeTime(date: Date): string {
  const now = new Date()
  const diffMs = now.getTime() - new Date(date).getTime()
  const diffMins = Math.floor(diffMs / 60000)
  const diffHours = Math.floor(diffMins / 60)
  const diffDays = Math.floor(diffHours / 24)

  if (diffMins < 1) return i18n.t("common:relative.justNow")
  if (diffMins < 60)
    return i18n.t("common:relative.minutesAgo", { count: diffMins })
  if (diffHours < 24)
    return i18n.t("common:relative.hoursAgo", { count: diffHours })
  if (diffDays < 7)
    return i18n.t("common:relative.daysAgo", { count: diffDays })
  return new Date(date).toLocaleDateString(i18n.language)
}
