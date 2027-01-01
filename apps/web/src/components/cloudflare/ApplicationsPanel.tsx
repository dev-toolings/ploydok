// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { Link } from "@tanstack/react-router"
import { useTranslation } from "react-i18next"
import { RiApps2Line, RiArrowRightLine, RiMoreLine } from "@remixicon/react"
import { cloudflareZoneForHostname } from "@ploydok/shared"
import { Badge } from "@workspace/ui/components/badge"
import { Button } from "@workspace/ui/components/button"
import { TableFrame } from "@workspace/ui/components/table-frame"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@workspace/ui/components/dropdown-menu"
import { Skeleton } from "@workspace/ui/components/skeleton"
import { cloudflareMessage } from "../../lib/cloudflare"
import { useDomainAccess } from "../../lib/domains"
import { useDateFormat } from "../../lib/time-zone"
import { AccessBadge } from "../domains/DomainCard"
import { Problem } from "./Controls"
import { PurgeDialog } from "./PurgeDialog"
import type { useCloudflareApplications } from "../../lib/cloudflare"
import type { CloudflareApplication, CloudflareZone } from "@ploydok/shared"

const CDN_BADGE = {
  pending: "outline",
  syncing: "outline",
  configured: "success",
  failed: "destructive",
} as const

function activeCdn(app: CloudflareApplication) {
  return app.cdn && app.cdn.status !== "disabled"
    ? { ...app.cdn, status: app.cdn.status }
    : null
}

function DomainsCell({
  app,
  zones,
}: {
  app: CloudflareApplication
  zones: Array<CloudflareZone>
}) {
  const { t } = useTranslation("cloudflare")
  // Live DNS, asked per application: a slow answer never holds the table.
  const access = useDomainAccess(app.hostnames.length ? app.id : "")
  if (!app.hostnames.length)
    return <span className="text-muted-foreground">{t("apps.noHost")}</span>
  return (
    <ul className="space-y-2">
      {app.hostnames.map((hostname) => {
        const tunnel = app.tunnels.find((route) => route.hostname === hostname)
        const found = access.data?.find((row) => row.hostname === hostname)
        return (
          <li
            key={hostname}
            className="flex flex-wrap items-center gap-x-3 gap-y-1"
          >
            <span className="min-w-0 [overflow-wrap:anywhere]">{hostname}</span>
            {tunnel ? (
              <Badge
                variant="outline"
                className="h-auto min-h-5 max-w-full [overflow-wrap:anywhere] whitespace-normal"
              >
                {t("apps.tunnel", { name: tunnel.tunnel })}
              </Badge>
            ) : found && found.access !== "unknown" ? (
              <AccessBadge access={found.access} />
            ) : access.isLoading ? (
              <Skeleton className="h-4 w-20" />
            ) : (
              <span className="text-xs text-muted-foreground">
                {t(
                  access.error
                    ? "apps.unverified"
                    : cloudflareZoneForHostname(zones, hostname)
                      ? "apps.unknown"
                      : "apps.outside"
                )}
              </span>
            )}
          </li>
        )
      })}
    </ul>
  )
}

function CacheCell({ app }: { app: CloudflareApplication }) {
  const { t } = useTranslation("cloudflare")
  const format = useDateFormat()
  const cdn = activeCdn(app)
  if (!cdn)
    return (
      <span className="font-normal text-muted-foreground">
        {t("syncState.disabled")}
      </span>
    )
  const detail = cdn.error
    ? cloudflareMessage(cdn.error)
    : cdn.lastPurgedAt &&
      t("lastPurge", { date: format.dateTime(cdn.lastPurgedAt) })
  return (
    <div className="max-w-64 space-y-1">
      <Badge variant={CDN_BADGE[cdn.status]}>
        {t("syncState." + cdn.status)}
      </Badge>
      {app.hostnames.length > 1 && (
        <p className="text-xs [overflow-wrap:anywhere] text-muted-foreground">
          {cdn.hostname}
        </p>
      )}
      {detail && (
        <p
          className={
            "text-xs leading-4 font-normal " +
            (cdn.error ? "text-destructive" : "text-muted-foreground")
          }
        >
          {detail}
        </p>
      )}
    </div>
  )
}

function RowActions({
  org,
  app,
  onPurged,
  canPurge,
}: {
  org: string
  app: CloudflareApplication
  onPurged: () => void
  canPurge: boolean
}) {
  const { t } = useTranslation("cloudflare")
  const [confirm, setConfirm] = React.useState(false)
  const trigger = React.useRef<HTMLButtonElement>(null)
  const cdn = activeCdn(app)
  const settings = {
    to: "/orgs/$orgSlug/apps/$id/domains",
    params: { orgSlug: org, id: app.id },
  } as const
  if (cdn?.status === "failed")
    return (
      <div className="flex justify-end">
        <Button
          asChild
          size="sm"
          variant="outline"
          className="pointer-coarse:min-h-11"
        >
          <Link
            {...settings}
            aria-label={t("apps.fixNamed", { name: app.name })}
          >
            {t("apps.fix")}
          </Link>
        </Button>
      </div>
    )
  return (
    <div className="flex justify-end">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            ref={trigger}
            type="button"
            size="icon-sm"
            className="pointer-coarse:size-11"
            variant="ghost"
            aria-label={t("apps.actionsNamed", { name: app.name })}
          >
            <RiMoreLine aria-hidden="true" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          className="w-48"
          onCloseAutoFocus={(event) => {
            if (confirm) event.preventDefault()
          }}
        >
          <DropdownMenuItem asChild>
            <Link {...settings}>{t("apps.configure")}</Link>
          </DropdownMenuItem>
          {canPurge && cdn?.status === "configured" && (
            <DropdownMenuItem onSelect={() => setConfirm(true)}>
              {t("apps.purge")}
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {confirm && cdn && (
        <PurgeDialog
          returnFocus={trigger}
          appId={app.id}
          host={cdn.hostname}
          onClose={() => setConfirm(false)}
          onPurged={onPurged}
        />
      )}
    </div>
  )
}

export function ApplicationsPanel({
  org,
  zones,
  applications,
  canPurge,
}: {
  org: string
  zones: Array<CloudflareZone>
  applications: ReturnType<typeof useCloudflareApplications>
  canPurge: boolean
}) {
  const { t } = useTranslation("cloudflare")
  const { data, error, isLoading, isFetching, refetch } = applications
  if (isLoading) return <Skeleton aria-busy="true" className="h-56" />
  if (error)
    return (
      <Problem error={error} retry={() => void refetch()} busy={isFetching} />
    )
  if (!data?.length)
    return (
      <div className="flex flex-col items-center rounded-2xl border border-panel-border bg-panel-inset px-5 py-10 text-center">
        <div className="mb-3 rounded-xl bg-panel p-3 text-muted-foreground">
          <RiApps2Line aria-hidden="true" className="size-5" />
        </div>
        <h2 className="font-medium">{t("apps.emptyTitle")}</h2>
        <p className="mt-1 max-w-md text-sm text-muted-foreground">
          {t("apps.empty")}
        </p>
        <Button
          asChild
          variant="outline"
          className="mt-4 pointer-coarse:min-h-11"
        >
          <Link to="/orgs/$orgSlug/apps" params={{ orgSlug: org }}>
            {t("apps.open")}
            <RiArrowRightLine aria-hidden="true" />
          </Link>
        </Button>
      </div>
    )
  return (
    <div className="@container space-y-3">
      <p className="max-w-2xl text-[13px] leading-5 text-pretty text-muted-foreground">
        {t("apps.intro")}
      </p>
      <TableFrame>
        <table
          aria-label={t("tabs.applications")}
          className="block w-full table-fixed text-left text-sm @2xl:table"
        >
          <thead className="sr-only text-xs text-muted-foreground @2xl:not-sr-only [&_th]:px-4 [&_th]:py-3 [&_th]:font-medium">
            <tr>
              <th scope="col" className="w-1/5">
                {t("application")}
              </th>
              <th scope="col">{t("apps.domainsAccess")}</th>
              <th scope="col" className="w-[28%]">
                {t("apps.cache")}
              </th>
              <th scope="col" className="w-28 text-right">
                {t("apps.actions")}
              </th>
            </tr>
          </thead>
          <tbody className="block divide-y divide-border @2xl:table-row-group">
            {data.map((app) => (
              <tr
                key={app.id}
                className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-2 p-3 [overflow-wrap:anywhere] @2xl:table-row @2xl:[&>*]:px-4 @2xl:[&>*]:py-3"
              >
                <th scope="row" className="font-medium">
                  <Link
                    to="/orgs/$orgSlug/apps/$id/domains"
                    params={{ orgSlug: org, id: app.id }}
                    className="rounded-sm underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-ring"
                  >
                    {app.name}
                  </Link>
                </th>
                <td className="col-span-2">
                  <DomainsCell app={app} zones={zones} />
                </td>
                <td className="col-span-2 flex items-baseline gap-2 @2xl:table-cell">
                  <span className="text-sm text-muted-foreground @2xl:hidden">
                    {t("apps.cache")}
                  </span>
                  <CacheCell app={app} />
                </td>
                <td className="col-start-2 row-start-1">
                  <RowActions
                    org={org}
                    app={app}
                    canPurge={canPurge}
                    onPurged={() => void refetch()}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </TableFrame>
    </div>
  )
}
