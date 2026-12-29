// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { Link } from "@tanstack/react-router"
import { useTranslation } from "react-i18next"
import { RiMoreLine } from "@remixicon/react"
import { cloudflareZoneForHostname } from "@ploydok/shared"
import { Badge } from "@workspace/ui/components/badge"
import { Button } from "@workspace/ui/components/button"
import { DataTable } from "@workspace/ui/components/data-table"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@workspace/ui/components/dropdown-menu"
import { Skeleton } from "@workspace/ui/components/skeleton"
import {
  cloudflareMessage,
  useCloudflareApplications,
} from "../../lib/cloudflare"
import { usePurgeAppCloudflareCdn } from "../../lib/apps/hooks"
import { useDomainAccess } from "../../lib/domains"
import { useDateFormat } from "../../lib/time-zone"
import { AccessBadge } from "../domains/DomainCard"
import { Confirmation, Problem } from "./Controls"
import type { ColumnDef } from "@workspace/ui/components/data-table"
import type { CloudflareApplication, CloudflareZone } from "@ploydok/shared"

const CDN_BADGE = {
  pending: "outline",
  syncing: "outline",
  configured: "success",
  failed: "destructive",
} as const

/** One line per hostname, the same height as in the hostname column. */
const LINE = "flex h-7 items-center whitespace-nowrap"

function activeCdn(app: CloudflareApplication) {
  return app.cdn && app.cdn.status !== "disabled"
    ? { ...app.cdn, status: app.cdn.status }
    : null
}

function AccessCell({
  app,
  zones,
}: {
  app: CloudflareApplication
  zones: Array<CloudflareZone>
}) {
  const { t } = useTranslation("cloudflare")
  // Live DNS, asked per application: a slow answer never holds the table.
  const access = useDomainAccess(app.hostnames.length ? app.id : "")
  return (
    <ul>
      {app.hostnames.map((hostname) => {
        const tunnel = app.tunnels.find((route) => route.hostname === hostname)
        const found = access.data?.find((row) => row.hostname === hostname)
        return (
          <li key={hostname} className={LINE}>
            {tunnel ? (
              <Badge variant="outline">
                {t("apps.tunnel", { name: tunnel.tunnel })}
              </Badge>
            ) : found && found.access !== "unknown" ? (
              <AccessBadge access={found.access} />
            ) : access.isLoading ? (
              <Skeleton className="h-4 w-20" />
            ) : (
              <span className="font-normal text-muted-foreground">
                {t(
                  cloudflareZoneForHostname(zones, hostname)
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
}: {
  org: string
  app: CloudflareApplication
  onPurged: () => void
}) {
  const { t } = useTranslation("cloudflare")
  const purge = usePurgeAppCloudflareCdn(app.id)
  const [confirm, setConfirm] = React.useState(false)
  const cdn = activeCdn(app)
  const settings = {
    to: "/orgs/$orgSlug/apps/$id/domains",
    params: { orgSlug: org, id: app.id },
  } as const
  if (cdn?.status === "failed")
    return (
      <div className="flex justify-end">
        <Button asChild size="sm" variant="outline">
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
            type="button"
            size="icon-sm"
            variant="ghost"
            aria-label={t("apps.actionsNamed", { name: app.name })}
          >
            <RiMoreLine aria-hidden="true" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem asChild>
            <Link {...settings}>{t("apps.configure")}</Link>
          </DropdownMenuItem>
          {cdn?.status === "configured" && (
            <DropdownMenuItem
              onSelect={() => {
                purge.reset()
                setConfirm(true)
              }}
            >
              {t("apps.purge")}
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {confirm && cdn && (
        <Confirmation
          title={t("apps.purge")}
          description={t("purgeHint", { host: cdn.hostname })}
          confirm={t("apps.purge")}
          pending={purge.isPending}
          error={purge.error}
          onClose={() => setConfirm(false)}
          onConfirm={() =>
            purge.mutate(undefined, {
              onSuccess: () => {
                setConfirm(false)
                onPurged()
              },
            })
          }
        />
      )}
    </div>
  )
}

export function ApplicationsPanel({
  org,
  zones,
}: {
  org: string
  zones: Array<CloudflareZone>
}) {
  const { t } = useTranslation("cloudflare")
  const { data, error, isLoading, isFetching, refetch } =
    useCloudflareApplications(org)
  const columns = React.useMemo<Array<ColumnDef<CloudflareApplication>>>(
    () => [
      {
        accessorKey: "name",
        header: t("application"),
        cell: ({ row: { original: app } }) => (
          <Link
            to="/orgs/$orgSlug/apps/$id/domains"
            params={{ orgSlug: org, id: app.id }}
            className="block max-w-56 min-w-28 rounded-sm break-words underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-ring"
          >
            {app.name}
          </Link>
        ),
      },
      {
        id: "hostnames",
        header: t("apps.domain"),
        cell: ({ row: { original: app } }) =>
          app.hostnames.length ? (
            <ul className="font-normal">
              {app.hostnames.map((hostname) => (
                <li key={hostname} className={LINE}>
                  <span className="max-w-72 truncate" title={hostname}>
                    {hostname}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <span className="font-normal text-muted-foreground">
              {t("apps.noHost")}
            </span>
          ),
      },
      {
        id: "access",
        header: t("apps.access"),
        cell: ({ row }) => <AccessCell app={row.original} zones={zones} />,
      },
      {
        id: "cache",
        header: t("apps.cache"),
        cell: ({ row }) => <CacheCell app={row.original} />,
      },
      {
        id: "actions",
        header: () => <span className="sr-only">{t("apps.actions")}</span>,
        cell: ({ row }) => (
          <RowActions
            org={org}
            app={row.original}
            onPurged={() => void refetch()}
          />
        ),
      },
    ],
    [t, org, zones, refetch]
  )
  if (isLoading) return <Skeleton aria-busy="true" className="h-56" />
  if (error)
    return (
      <Problem error={error} retry={() => void refetch()} busy={isFetching} />
    )
  if (!data?.length)
    return (
      <div className="space-y-4 rounded-2xl bg-panel p-8 text-center">
        <p className="text-sm text-muted-foreground">{t("apps.empty")}</p>
        <Button asChild size="sm">
          <Link to="/orgs/$orgSlug/apps" params={{ orgSlug: org }}>
            {t("apps.open")}
          </Link>
        </Button>
      </div>
    )
  return (
    <DataTable
      columns={columns}
      rows={data}
      paginate={false}
      className="min-w-0"
    />
  )
}
