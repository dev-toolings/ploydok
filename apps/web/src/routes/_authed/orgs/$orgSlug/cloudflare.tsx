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
import { AccessForm } from "../../../../components/cloudflare/AccessForm"
import { ApiTokenForm } from "../../../../components/cloudflare/ApiTokenForm"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "../../../../components/i18n/dialog"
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
  cloudflareMessage,
  cloudflareTabs,
  useCloudflareApplications,
  useCloudflareConnection,
  useDnsRecords,
  useTunnels,
  useZones,
} from "../../../../lib/cloudflare"
import { useMembers } from "../../../../lib/memberships"
import type { CloudflareTab } from "../../../../lib/cloudflare"
import type {
  CloudflareConnection,
  CloudflareFeature,
  CloudflareZone,
} from "@ploydok/shared"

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

function ConnectionPage({ children }: { children?: React.ReactNode }) {
  return (
    <ShellPage
      compactHeader
      title={<ProviderTitle />}
      actions={<CloudflareHelp />}
    >
      {children ?? <Skeleton className="h-64 rounded-2xl" aria-busy="true" />}
    </ShellPage>
  )
}

function ConnectionIssue({
  title,
  message,
  children,
}: {
  title: string
  message: string
  children: React.ReactNode
}) {
  return (
    <ConnectionPage>
      <div
        role="alert"
        className="flex min-h-64 flex-col items-center justify-center rounded-2xl border border-panel-border bg-panel-inset px-5 py-10 text-center"
      >
        <div className="mb-3 rounded-xl bg-warn-100/30 p-3 text-warn-700 dark:bg-warn-600/15 dark:text-warn-100">
          <RiErrorWarningLine className="size-5" aria-hidden="true" />
        </div>
        <h2 className="font-medium">{title}</h2>
        <p className="mt-1 max-w-md text-sm text-pretty text-muted-foreground">
          {message}
        </p>
        <div className="mt-4 max-w-full [&>button]:h-auto [&>button]:min-h-8 [&>button]:py-1.5 [&>button]:whitespace-normal pointer-coarse:[&>button]:min-h-11">
          {children}
        </div>
      </div>
    </ConnectionPage>
  )
}

function RenewAccess({
  org,
  connection,
  tab,
}: {
  org: string
  connection: CloudflareConnection
  tab: CloudflareTab
}) {
  const { t } = useTranslation("cloudflare")
  const [open, setOpen] = React.useState(false)
  const { oauth } = connection
  const label = t(oauth ? "oauth.reconnect" : "replace")
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button type="button">{label}</Button>
      </DialogTrigger>
      <DialogContent className="max-h-[90dvh] grid-cols-1 grid-rows-[auto_minmax(0,1fr)] sm:max-w-xl">
        <DialogHeader className="pr-10">
          <DialogTitle>{label}</DialogTitle>
          <DialogDescription>
            {t(oauth ? "oauth.hint" : "token.replaceHint")}
          </DialogDescription>
        </DialogHeader>
        <div className="min-h-0 overflow-y-auto p-1">
          {oauth ? (
            <AccessForm
              org={org}
              initial={oauth.features}
              returnTo={tab}
              submit={label}
            />
          ) : (
            <ApiTokenForm
              org={org}
              replace
              onCancel={() => setOpen(false)}
              onSaved={() => setOpen(false)}
            />
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}

function CloudflarePage() {
  const { orgSlug } = Route.useParams()
  return (
    <div className="mx-auto flex w-full max-w-6xl min-w-0 flex-col">
      <WorkspaceAccess key={orgSlug} orgSlug={orgSlug} />
    </div>
  )
}

function WorkspaceAccess({ orgSlug }: { orgSlug: string }) {
  const search = Route.useSearch()
  const { t } = useTranslation(["cloudflare", "common"])
  const members = useMembers(orgSlug)
  const owner =
    members.data?.members.some((m) => m.is_me && m.role === "owner") ?? false
  const connection = useCloudflareConnection(orgSlug, owner)
  const current = connection.data
  const expired = current?.oauth?.status === "expired"
  const zones = useZones(
    orgSlug,
    owner &&
      !!current?.connected &&
      !expired &&
      !members.error &&
      !connection.error
  )
  // Keep the retry action mounted while React Query clears the initial error.
  const [retrying, setRetrying] = React.useState<{
    error: Error | null
  } | null>(null)
  const error =
    members.error ?? connection.error ?? zones.error ?? retrying?.error ?? null
  const code = error instanceof ApiError ? error.code : undefined
  const retry = async () => {
    setRetrying({ error })
    try {
      if (members.error) await members.refetch()
      else if (connection.error || expired || code === "CF_CONNECT_FIRST")
        await connection.refetch()
      else await zones.refetch()
    } finally {
      setRetrying(null)
    }
  }
  const checkAgain = (
    <Button type="button" loading={!!retrying} onClick={() => void retry()}>
      {t("workspace.checkAgain")}
    </Button>
  )
  const failure = (
    <ConnectionIssue
      title={t("client.refusedTitle")}
      message={cloudflareMessage(error)}
    >
      <Button type="button" loading={!!retrying} onClick={() => void retry()}>
        {t("common:retry")}
      </Button>
    </ConnectionIssue>
  )
  if (members.error || connection.error) return failure
  if (members.isPending || (owner && connection.isPending))
    return retrying ? failure : <ConnectionPage />
  if (!owner || !current)
    return (
      <ConnectionPage>
        <p role="alert" className="text-sm text-muted-foreground">
          {t("ownerOnly")}
        </p>
      </ConnectionPage>
    )
  if (!current.connected)
    return (
      <ConnectionPage>
        <Problem error={search.error} />
        <ConnectWelcome org={orgSlug} client={current.client} />
      </ConnectionPage>
    )

  // A stored connection is only a configuration. Reading the zones verifies access.
  const tab =
    search.tab && search.tab !== "connection" ? search.tab : "applications"
  const { client } = current
  if (!expired && code === "CF_OAUTH_CLIENT")
    return (
      <ConnectionIssue
        title={t("client.refusedTitle")}
        message={t(client.canManage ? "client.refused" : "client.refusedWait")}
      >
        {client.canManage ? (
          <OAuthClientDialog repair>
            <Button type="button">{t("client.repair")}</Button>
          </OAuthClientDialog>
        ) : (
          checkAgain
        )}
      </ConnectionIssue>
    )
  if (expired || code === "CF_RECONNECT")
    return (
      <ConnectionIssue
        title={t("details.expired")}
        message={t(
          client.configured
            ? "oauth.expired"
            : client.canManage
              ? "welcome.next.prepare"
              : "welcome.next.wait"
        )}
      >
        {client.configured ? (
          <RenewAccess org={orgSlug} connection={current} tab={tab} />
        ) : client.canManage ? (
          <OAuthClientDialog>
            <Button type="button">{t("welcome.prepare")}</Button>
          </OAuthClientDialog>
        ) : (
          checkAgain
        )}
      </ConnectionIssue>
    )
  if (
    !current.oauth &&
    (code === "CF_PERMISSION" || code === "CF_INVALID_TOKEN")
  )
    return (
      <ConnectionIssue
        title={t("client.refusedTitle")}
        message={cloudflareMessage(error)}
      >
        <RenewAccess org={orgSlug} connection={current} tab={tab} />
      </ConnectionIssue>
    )
  if (error) return failure
  if (!zones.data) return <ConnectionPage />
  return (
    <ConnectedPage
      orgSlug={orgSlug}
      connection={current}
      available={zones.data}
      tab={tab}
      refreshZones={zones.refetch}
      refreshing={zones.isFetching}
    />
  )
}

function ConnectedPage({
  orgSlug,
  connection,
  available,
  tab,
  refreshZones,
  refreshing,
}: {
  orgSlug: string
  connection: CloudflareConnection
  available: Array<CloudflareZone>
  tab: CloudflareTab
  refreshZones: () => Promise<unknown>
  refreshing: boolean
}) {
  const search = Route.useSearch()
  const { t } = useTranslation(["cloudflare", "common"])
  const navigate = Route.useNavigate()
  const { oauth } = connection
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
  const applications = useCloudflareApplications(
    orgSlug,
    tab === "applications"
  )
  const records = useDnsRecords(orgSlug, tab === "dns" && zone ? zone.id : "")
  const tunnels = useTunnels(
    orgSlug,
    tab === "tunnels" && allowed("tunnels") ? account : ""
  )
  // Only the first tab participates in the page load. Later changes keep the tabs visible.
  const [initialTab] = React.useState(tab)
  if (
    tab === initialTab &&
    !selected &&
    !chosenAccount &&
    ((applications.isEnabled && applications.isPending) ||
      (records.isEnabled && records.isPending) ||
      (tunnels.isEnabled && tunnels.isPending))
  )
    return <ConnectionPage />
  const summary = available.length ? (
    <span className="block [overflow-wrap:anywhere]">
      {t("summary", {
        count: available.length,
        account: accounts.map((a) => a.label).join(", ") || t("account"),
      })}
    </span>
  ) : undefined
  return (
    <ShellPage
      compactHeader
      title={<ProviderTitle connected />}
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
      <Problem error={search.error} />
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
            zones={available}
            applications={applications}
            canPurge={allowed("cdn")}
          />
        </TabsContent>
        <TabsContent value="dns">
          {zone ? (
            <DnsPanel
              key={zone.id}
              org={orgSlug}
              zone={zone}
              zones={available}
              onZoneChange={setSelected}
              records={records}
              refreshZones={refreshZones}
            />
          ) : (
            <AccessNotice title={t("zone")} message={t("noZones")}>
              <Button
                type="button"
                variant="outline"
                loading={refreshing}
                onClick={() => void refreshZones()}
              >
                {t("common:refresh")}
              </Button>
            </AccessNotice>
          )}
        </TabsContent>
        <TabsContent value="tunnels" className="space-y-4">
          {!allowed("tunnels") && (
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
          <TunnelPanel
            org={orgSlug}
            data={tunnels}
            accountId={allowed("tunnels") ? account : ""}
            zones={available.filter((z) => z.accountId === account)}
          />
        </TabsContent>
      </Tabs>
      <ConnectionSheet
        org={orgSlug}
        connection={connection}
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
