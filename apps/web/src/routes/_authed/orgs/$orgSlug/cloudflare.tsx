// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { Link, createFileRoute } from "@tanstack/react-router"
import { useTranslation } from "react-i18next"
import { RiArrowRightLine, RiRefreshLine } from "@remixicon/react"
import { Badge } from "@workspace/ui/components/badge"
import { Button } from "@workspace/ui/components/button"
import { Skeleton } from "@workspace/ui/components/skeleton"
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@workspace/ui/components/tabs"
import { ShellPage, ShellPanel } from "../../../../components/layout/AppShell"
import { Choice, Problem } from "../../../../components/cloudflare/Controls"
import { ConnectionPanel } from "../../../../components/cloudflare/ConnectionPanel"
import { DnsPanel } from "../../../../components/cloudflare/DnsPanel"
import { TunnelPanel } from "../../../../components/cloudflare/TunnelPanel"
import { createPageHead } from "../../../../lib/page-metadata"
import { useCloudflareConnection, useZones } from "../../../../lib/cloudflare"
import { useStorageDestinations } from "../../../../lib/storage-destinations"
import { useMembers } from "../../../../lib/memberships"
import type { CloudflareZone } from "@ploydok/shared"

const sections = ["connection", "dns", "tunnels", "r2"] as const
type Section = (typeof sections)[number]

export const Route = createFileRoute("/_authed/orgs/$orgSlug/cloudflare")({
  head: createPageHead("cloudflare"),
  validateSearch: (search: Record<string, unknown>): { tab?: Section } => {
    const tab = sections.find((s) => s === search.tab)
    return tab ? { tab } : {}
  },
  component: CloudflarePage,
})

function R2Panel({ org }: { org: string }) {
  const { t } = useTranslation("cloudflare")
  const data = useStorageDestinations(org)
  const buckets = data.data?.filter((d) => d.provider === "cloudflare-r2") ?? []
  return (
    <ShellPanel
      title={t("r2Title")}
      description={t("r2Hint")}
      action={
        <Button asChild size="sm">
          <Link
            to="/orgs/$orgSlug/storage"
            params={{ orgSlug: org }}
            search={{ provider: "cloudflare-r2" }}
          >
            {t("r2Connect")}
            <RiArrowRightLine aria-hidden="true" />
          </Link>
        </Button>
      }
    >
      {data.isLoading ? (
        <Skeleton aria-busy="true" className="h-20" />
      ) : data.error ? (
        <Problem
          error={data.error}
          retry={() => void data.refetch()}
          busy={data.isFetching}
        />
      ) : !buckets.length ? (
        <p className="rounded-lg bg-panel-inset p-5 text-center text-sm text-muted-foreground">
          {t("r2Empty")}
        </p>
      ) : (
        <ul className="divide-y divide-border">
          {buckets.map((d) => (
            <li
              key={d.id}
              className="flex flex-wrap items-center justify-between gap-3 py-3"
            >
              <div className="min-w-0">
                <p className="font-medium break-all">{d.name}</p>
                <p className="font-mono text-xs break-all text-muted-foreground">
                  {d.bucket}
                </p>
              </div>
              <Badge
                variant={
                  d.lastTestStatus === "failure" ? "destructive" : "outline"
                }
              >
                {t("r2Status." + (d.lastTestStatus ?? "unknown"))}
              </Badge>
            </li>
          ))}
        </ul>
      )}
      <Link
        className="mt-4 inline-block text-sm font-medium underline underline-offset-2"
        to="/orgs/$orgSlug/storage"
        params={{ orgSlug: org }}
      >
        {t("manageR2")}
      </Link>
    </ShellPanel>
  )
}

function ZoneSelector({
  zones,
  zone,
  setZone,
  refresh,
}: {
  zones: Array<CloudflareZone>
  zone: CloudflareZone
  setZone: (id: string) => void
  refresh: () => Promise<unknown>
}) {
  const { t } = useTranslation(["cloudflare", "common"])
  const [busy, setBusy] = React.useState(false)
  const reload = async () => {
    setBusy(true)
    try {
      await refresh()
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="flex flex-wrap items-end gap-3">
      <div className="min-w-0 flex-1 sm:max-w-sm">
        <Choice
          label={t("zone")}
          value={zone.id}
          onChange={setZone}
          options={zones.map((z) => ({ value: z.id, label: z.name }))}
        />
      </div>
      <div className="flex min-h-9 flex-wrap items-center gap-2">
        {zone.plan && <Badge variant="outline">{zone.plan}</Badge>}
        <Badge variant="secondary">
          {zone.status === "active" ? t("active") : t("notActive")}
        </Badge>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => void reload()}
          loading={busy}
          aria-label={t("reloadZones")}
        >
          <RiRefreshLine aria-hidden="true" />
          {t("common:refresh")}
        </Button>
      </div>
    </div>
  )
}

function CloudflarePage() {
  const { orgSlug } = Route.useParams()
  const { tab = "connection" } = Route.useSearch()
  const { t } = useTranslation("cloudflare")
  const navigate = Route.useNavigate()
  const members = useMembers(orgSlug)
  const owner =
    members.data?.members.some((m) => m.is_me && m.role === "owner") ?? false
  const connection = useCloudflareConnection(orgSlug, owner)
  const connected = !!connection.data?.connected
  const zones = useZones(orgSlug, owner && connected)
  const available = connected ? (zones.data ?? []) : []
  const [selected, setSelected] = React.useState("")
  const zone = available.find((z) => z.id === selected) ?? available.at(0)
  const account = zone?.accountId ?? connection.data?.accountId ?? ""
  return (
    <ShellPage title={t("title")} description={t("description")}>
      {members.isLoading || connection.isLoading ? (
        <Skeleton className="h-48" aria-busy="true" />
      ) : members.error || connection.error ? (
        <Problem
          error={members.error ?? connection.error}
          busy={members.isFetching || connection.isFetching}
          retry={() =>
            void (members.error ? members.refetch() : connection.refetch())
          }
        />
      ) : !owner ? (
        <p role="alert" className="text-sm text-muted-foreground">
          {t("ownerOnly")}
        </p>
      ) : (
        <Tabs
          value={tab}
          onValueChange={(value) =>
            void navigate({ search: { tab: value as Section } })
          }
          className="min-w-0 gap-5"
        >
          <TabsList
            variant="line"
            className="justify-start gap-x-3 border-b border-border"
            aria-label={t("title")}
          >
            {sections.map((s) => (
              <TabsTrigger key={s} value={s}>
                {t("tabs." + s)}
              </TabsTrigger>
            ))}
          </TabsList>
          {zones.error && connected && tab !== "r2" && (
            <Problem
              error={zones.error}
              retry={() => void zones.refetch()}
              busy={zones.isFetching}
            />
          )}
          {zone && tab !== "r2" && (
            <ZoneSelector
              zone={zone}
              zones={available}
              setZone={setSelected}
              refresh={zones.refetch}
            />
          )}
          <TabsContent value="connection">
            <ConnectionPanel
              key={orgSlug}
              org={orgSlug}
              connected={connected}
              accountId={connection.data?.accountId ?? null}
              zones={available}
            />
          </TabsContent>
          <TabsContent value="dns">
            {zones.isLoading ? (
              <Skeleton aria-busy="true" className="h-40" />
            ) : zone ? (
              <DnsPanel key={zone.id} org={orgSlug} zone={zone} />
            ) : (
              <ShellPanel
                title={t("tabs.dns")}
                description={t(connected ? "noZones" : "connectFirst")}
              >
                <Button asChild size="sm">
                  <Link
                    to="/orgs/$orgSlug/cloudflare"
                    params={{ orgSlug }}
                    search={{ tab: "connection" }}
                  >
                    {t("tabs.connection")}
                  </Link>
                </Button>
              </ShellPanel>
            )}
          </TabsContent>
          <TabsContent value="tunnels">
            <TunnelPanel
              key={orgSlug + account}
              org={orgSlug}
              accountId={account}
              zones={available.filter((z) => z.accountId === account)}
            />
          </TabsContent>
          <TabsContent value="r2">
            <R2Panel org={orgSlug} />
          </TabsContent>
        </Tabs>
      )}
    </ShellPage>
  )
}
