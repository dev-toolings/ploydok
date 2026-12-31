// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { createFileRoute } from "@tanstack/react-router"
import { useTranslation } from "react-i18next"
import {
  RiApps2Line,
  RiErrorWarningLine,
  RiGlobalLine,
  RiRouteLine,
} from "@remixicon/react"
import { Badge } from "@workspace/ui/components/badge"
import { Button } from "@workspace/ui/components/button"
import { Skeleton } from "@workspace/ui/components/skeleton"
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@workspace/ui/components/tabs"
import { ShellPage } from "../../../../components/layout/AppShell"
import { ApplicationsPanel } from "../../../../components/cloudflare/ApplicationsPanel"
import { Choice, Problem } from "../../../../components/cloudflare/Controls"
import { ConnectWelcome } from "../../../../components/cloudflare/ConnectWelcome"
import { ConnectionSheet } from "../../../../components/cloudflare/ConnectionSheet"
import {
  CloudflareHelp,
  ConnectionMenu,
} from "../../../../components/cloudflare/ConnectionMenu"
import { OAuthClientDialog } from "../../../../components/cloudflare/OAuthClientDialog"
import { DnsPanel } from "../../../../components/cloudflare/DnsPanel"
import { TunnelPanel } from "../../../../components/cloudflare/TunnelPanel"
import { createPageHead } from "../../../../lib/page-metadata"
import { ApiError } from "../../../../lib/api"
import {
  cloudflareTabs,
  useCloudflareConnection,
  useZones,
} from "../../../../lib/cloudflare"
import { useMembers } from "../../../../lib/memberships"
import type { CloudflareTab } from "../../../../lib/cloudflare"
import type { CloudflareConnection, CloudflareFeature } from "@ploydok/shared"

const icons = {
  applications: RiApps2Line,
  dns: RiGlobalLine,
  tunnels: RiRouteLine,
}

export const Route = createFileRoute("/_authed/orgs/$orgSlug/cloudflare")({
  head: createPageHead("cloudflare"),
  validateSearch: (
    search: Record<string, unknown>
  ): {
    /** `connection` opens the connection panel over the applications. */
    tab?: CloudflareTab | "connection"
    manage?: true
    error?: string
  } => {
    const tab = [...cloudflareTabs, "connection" as const].find(
      (s) => s === search.tab
    )
    // Set by the OAuth return page. Only our own codes are displayed.
    const error = /^CF_[A-Z_]+$/.exec(String(search.error))?.[0]
    return {
      ...(tab ? { tab } : {}),
      ...(search.manage === true ? { manage: true } : {}),
      ...(error ? { error } : {}),
    }
  },
  component: CloudflarePage,
})

function ProviderTitle({ connected }: { connected?: boolean }) {
  const { t } = useTranslation("cloudflare")
  return (
    <span className="flex flex-wrap items-center gap-2.5">
      <img
        src="/icons/storage/cloudflare-r2.svg"
        alt=""
        width={36}
        height={16}
      />
      {t("title")}
      {connected && <Badge variant="success">{t("workspace.connected")}</Badge>}
    </span>
  )
}

function AccessNotice({
  title,
  message,
  children,
}: {
  title: string
  message: string
  children: React.ReactNode
}) {
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center gap-4 rounded-2xl bg-warn-100/20 p-4 text-sm dark:bg-warn-600/15"
    >
      <div className="flex min-w-0 flex-1 basis-96 items-start gap-3">
        <RiErrorWarningLine
          className="size-5 shrink-0 text-warn-700 dark:text-warn-100"
          aria-hidden="true"
        />
        <div className="max-w-2xl space-y-1">
          <h2 className="font-medium">{title}</h2>
          <p className="leading-5 text-pretty text-foreground/80">{message}</p>
        </div>
      </div>
      <div className="flex max-w-full flex-wrap gap-2 max-sm:pl-8 [&>button]:h-auto [&>button]:min-h-8 [&>button]:py-1.5 [&>button]:whitespace-normal pointer-coarse:[&>button]:min-h-11">
        {children}
      </div>
    </div>
  )
}

function CloudflarePage() {
  const { orgSlug } = Route.useParams()
  const { error: returned } = Route.useSearch()
  const { t } = useTranslation("cloudflare")
  const members = useMembers(orgSlug)
  const owner =
    members.data?.members.some((m) => m.is_me && m.role === "owner") ?? false
  const connection = useCloudflareConnection(orgSlug, owner)
  if (owner && connection.data?.connected)
    return (
      <div className="mx-auto flex w-full max-w-6xl min-w-0 flex-col">
        <ConnectedPage
          key={orgSlug}
          orgSlug={orgSlug}
          connection={connection.data}
        />
      </div>
    )
  return (
    <div className="mx-auto flex w-full max-w-[748px] min-w-0 flex-col">
      <ShellPage
        compactHeader
        title={<ProviderTitle />}
        actions={<CloudflareHelp />}
      >
        {members.isLoading || connection.isLoading ? (
          <Skeleton className="h-72" aria-busy="true" />
        ) : members.error || connection.error ? (
          <Problem
            error={members.error ?? connection.error}
            busy={members.isFetching || connection.isFetching}
            retry={() =>
              void (members.error ? members.refetch() : connection.refetch())
            }
          />
        ) : !owner || !connection.data ? (
          <p role="alert" className="text-sm text-muted-foreground">
            {t("ownerOnly")}
          </p>
        ) : (
          <>
            <Problem error={returned} />
            <ConnectWelcome
              key={orgSlug}
              org={orgSlug}
              client={connection.data.client}
            />
          </>
        )}
      </ShellPage>
    </div>
  )
}

function ConnectedPage({
  orgSlug,
  connection,
}: {
  orgSlug: string
  connection: CloudflareConnection
}) {
  const search = Route.useSearch()
  const { t } = useTranslation(["cloudflare", "common"])
  const navigate = Route.useNavigate()
  const { oauth } = connection
  const zones = useZones(orgSlug, oauth?.status !== "expired")
  // React Query clears the initial error during a retry. Keep the action
  // mounted until the check finishes so it retains focus and shows progress.
  const [retried, setRetried] = React.useState<unknown>(null)
  const zonesError = zones.error ?? retried
  const retry = async () => {
    setRetried(zones.error)
    try {
      await zones.refetch()
    } finally {
      setRetried(null)
    }
  }
  // Cloudflare can end the grant between two reads of the connection.
  const expired =
    oauth?.status === "expired" ||
    (zonesError instanceof ApiError && zonesError.code === "CF_RECONNECT")
  // The credentials of the instance are wrong: retrying alone cannot help.
  const refused =
    !expired &&
    zonesError instanceof ApiError &&
    zonesError.code === "CF_OAUTH_CLIENT"
  const unavailable = expired || !!zonesError
  const available = unavailable ? [] : (zones.data ?? [])
  const tab =
    search.tab && search.tab !== "connection" ? search.tab : "applications"
  const managing = search.manage === true || search.tab === "connection"
  const menuButton = React.useRef<HTMLButtonElement>(null)
  const opener = React.useRef<HTMLButtonElement>(null)
  const [requested, setRequested] = React.useState<"tunnels">()
  const manage = (open: boolean) =>
    void navigate({
      search: { tab, ...(open ? { manage: true } : {}) },
      replace: true,
    })
  const openConnection = (
    button: HTMLButtonElement | null,
    feature?: "tunnels"
  ) => {
    opener.current = button
    setRequested(feature)
    manage(true)
  }
  const [selected, setSelected] = React.useState("")
  const zone = available.find((z) => z.id === selected) ?? available.at(0)
  const accounts = [
    ...new Map(
      available.flatMap((z) =>
        z.accountId ? [[z.accountId, z.accountName ?? z.accountId]] : []
      )
    ),
  ].map(([value, label]) => ({ value, label }))
  const [chosenAccount, setChosenAccount] = React.useState("")
  const account =
    accounts.find((a) => a.value === chosenAccount)?.value ??
    accounts.at(0)?.value ??
    ""
  // An API token does not tell its permissions: Cloudflare answers for it.
  const allowed = (feature: CloudflareFeature) =>
    !oauth || oauth.features.includes(feature)
  const verified = !!zones.data && !unavailable
  const summary =
    verified && available.length ? (
      <span className="block [overflow-wrap:anywhere]">
        {t("summary", {
          count: available.length,
          account: accounts.map((a) => a.label).join(", ") || t("account"),
        })}
      </span>
    ) : zones.isLoading && !zonesError ? (
      <span
        aria-busy="true"
        className="inline-block h-4 w-44 max-w-full skeleton-surface rounded-md align-middle"
      />
    ) : undefined
  return (
    <ShellPage
      compactHeader
      title={<ProviderTitle connected={verified} />}
      description={summary}
      actions={
        <div className="flex flex-wrap items-center gap-1">
          <CloudflareHelp />
          <ConnectionMenu
            canManage={connection.client.canManage}
            trigger={menuButton}
            connect={() => openConnection(menuButton.current)}
          />
        </div>
      }
    >
      {search.error &&
        !(
          zonesError instanceof ApiError && zonesError.code === search.error
        ) && <Problem error={search.error} />}
      {refused ? (
        <AccessNotice
          title={t("client.refusedTitle")}
          message={t(
            connection.client.canManage
              ? "client.refused"
              : "client.refusedWait"
          )}
        >
          {connection.client.canManage ? (
            <OAuthClientDialog repair>
              <Button type="button">{t("client.repair")}</Button>
            </OAuthClientDialog>
          ) : (
            <Button
              type="button"
              variant="outline"
              loading={zones.isFetching}
              onClick={() => void retry()}
            >
              {t("workspace.checkAgain")}
            </Button>
          )}
        </AccessNotice>
      ) : expired ? (
        <AccessNotice
          title={t("details.expired")}
          message={t(
            connection.client.configured
              ? "oauth.expired"
              : connection.client.canManage
                ? "welcome.next.prepare"
                : "welcome.next.wait"
          )}
        >
          {connection.client.configured ? (
            <Button
              type="button"
              onClick={(event) => openConnection(event.currentTarget)}
            >
              {t("oauth.reconnect")}
            </Button>
          ) : (
            connection.client.canManage && (
              <OAuthClientDialog>
                <Button type="button">{t("welcome.prepare")}</Button>
              </OAuthClientDialog>
            )
          )}
        </AccessNotice>
      ) : (
        <Problem
          error={zonesError}
          retry={() => void retry()}
          busy={zones.isFetching}
        />
      )}
      <Tabs
        value={tab}
        onValueChange={(value) =>
          void navigate({ search: { tab: value as CloudflareTab } })
        }
        className="min-w-0 gap-5"
      >
        <TabsList aria-label={t("title")} className="flex-nowrap max-sm:w-full">
          {cloudflareTabs.map((section) => {
            const Icon = icons[section]
            return (
              <TabsTrigger
                key={section}
                value={section}
                className="min-h-8 px-3 text-[13px] max-sm:min-h-10 max-sm:px-1.5"
              >
                <Icon aria-hidden="true" className="max-sm:hidden" />
                {t("tabs." + section)}
              </TabsTrigger>
            )
          })}
        </TabsList>
        <TabsContent value="applications">
          <ApplicationsPanel
            org={orgSlug}
            zones={verified ? available : undefined}
            canPurge={verified && allowed("cdn")}
          />
        </TabsContent>
        <TabsContent value="dns">
          {unavailable ? (
            <div className="flex flex-col items-center gap-2 rounded-2xl border border-panel-border bg-panel-inset px-5 py-10 text-center">
              <RiGlobalLine
                aria-hidden="true"
                className="mb-1 size-6 text-muted-foreground"
              />
              <h2 className="font-medium">{t("workspace.dnsUnavailable")}</h2>
              <p className="text-muted-foreground">{t("oauth.unavailable")}</p>
            </div>
          ) : zones.isLoading ? (
            <Skeleton aria-busy="true" className="h-40" />
          ) : zone ? (
            <DnsPanel
              key={zone.id}
              org={orgSlug}
              zone={zone}
              zones={available}
              onZoneChange={setSelected}
              refreshZones={zones.refetch}
            />
          ) : (
            <AccessNotice title={t("zone")} message={t("noZones")}>
              <Button
                type="button"
                variant="outline"
                loading={zones.isFetching}
                onClick={() => void retry()}
              >
                {t("common:refresh")}
              </Button>
            </AccessNotice>
          )}
        </TabsContent>
        <TabsContent value="tunnels" className="space-y-4">
          {!unavailable && !allowed("tunnels") && (
            <AccessNotice
              title={t("workspace.addTunnels")}
              message={t("oauth.missing", {
                feature: t("feature.tunnels.title"),
              })}
            >
              <Button
                type="button"
                onClick={(event) =>
                  openConnection(event.currentTarget, "tunnels")
                }
              >
                {t("oauth.add")}
              </Button>
            </AccessNotice>
          )}
          {accounts.length > 1 && allowed("tunnels") && (
            <div className="sm:max-w-sm">
              <Choice
                label={t("account")}
                value={account}
                onChange={setChosenAccount}
                options={accounts}
              />
            </div>
          )}
          {zones.isLoading && !unavailable ? (
            <Skeleton aria-busy="true" className="h-40" />
          ) : (
            <TunnelPanel
              org={orgSlug}
              accountId={allowed("tunnels") ? account : ""}
              zones={available.filter((z) => z.accountId === account)}
            />
          )}
        </TabsContent>
      </Tabs>
      <ConnectionSheet
        org={orgSlug}
        connection={
          expired && oauth
            ? { ...connection, oauth: { ...oauth, status: "expired" } }
            : connection
        }
        refused={refused}
        zones={available}
        open={managing}
        onOpenChange={manage}
        onReturnFocus={() => {
          const button = opener.current?.isConnected
            ? opener.current
            : menuButton.current
          button?.focus()
        }}
        requested={requested}
        returnTo={tab}
      />
    </ShellPage>
  )
}
