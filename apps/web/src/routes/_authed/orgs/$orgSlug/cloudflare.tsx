// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { createFileRoute } from "@tanstack/react-router"
import { useTranslation } from "react-i18next"
import { RiLoader4Line, RiRefreshLine } from "@remixicon/react"
import { toast } from "sonner"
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
import { OAuthClientDialog } from "../../../../components/cloudflare/OAuthClientDialog"
import { DnsPanel } from "../../../../components/cloudflare/DnsPanel"
import { TunnelPanel } from "../../../../components/cloudflare/TunnelPanel"
import { createPageHead } from "../../../../lib/page-metadata"
import { ApiError } from "../../../../lib/api"
import {
  cloudflareMessage,
  useCloudflareConnection,
  useZones,
} from "../../../../lib/cloudflare"
import { runPendingAction } from "../../../../lib/hooks/use-pending-action"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "../../../../components/i18n/dialog"
import { useMembers } from "../../../../lib/memberships"
import type {
  CloudflareConnection,
  CloudflareFeature,
  CloudflareZone,
} from "@ploydok/shared"

const sections = ["applications", "dns", "tunnels"] as const
type Section = (typeof sections)[number]

export const Route = createFileRoute("/_authed/orgs/$orgSlug/cloudflare")({
  head: createPageHead("cloudflare"),
  validateSearch: (
    search: Record<string, unknown>
  ): {
    /** `connection` opens the connection panel over the applications. */
    tab?: Section | "connection"
    manage?: true
    error?: string
  } => {
    const tab = [...sections, "connection" as const].find(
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

/** Says what is missing and opens the panel that fixes it. */
function AccessNotice({
  message,
  children,
}: {
  message: string
  children: React.ReactNode
}) {
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-panel p-4"
    >
      <p className="max-w-2xl min-w-0 flex-1 basis-72 text-sm leading-6">
        {message}
      </p>
      <div className="flex flex-wrap items-center gap-2">{children}</div>
    </div>
  )
}

/** Covers the page while Cloudflare answers. Closing it only hides it. */
function RetryDialog({
  open,
  onClose,
  opener,
}: {
  open: boolean
  onClose: () => void
  /** Gets the focus back. */
  opener: React.RefObject<HTMLElement | null>
}) {
  const { t } = useTranslation("cloudflare")
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        aria-busy="true"
        className="sm:max-w-sm"
        onInteractOutside={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          opener.current?.focus()
        }}
      >
        <DialogHeader className="items-center py-4 text-center">
          <RiLoader4Line
            aria-hidden="true"
            className="mb-2 size-6 animate-spin text-muted-foreground"
          />
          <DialogTitle>{t("retrying.title")}</DialogTitle>
          <DialogDescription>{t("retrying.hint")}</DialogDescription>
        </DialogHeader>
      </DialogContent>
    </Dialog>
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
  if (connection.data?.connected)
    return (
      <ConnectedPage
        key={orgSlug}
        orgSlug={orgSlug}
        connection={connection.data}
      />
    )
  return (
    <ShellPage title={t("title")}>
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
  // A new request clears the query error. Keeping it until the answer leaves
  // the notice in place behind the dialog.
  const [retried, setRetried] = React.useState<unknown>(null)
  const [retrying, setRetrying] = React.useState(false)
  const retryButton = React.useRef<HTMLElement>(null)
  const zonesError = zones.error ?? retried
  const retry = async () => {
    retryButton.current = document.activeElement as HTMLElement | null
    setRetried(zones.error)
    setRetrying(true)
    const { error } = await runPendingAction(() => zones.refetch())
    setRetried(null)
    setRetrying(false)
    if (error) toast.error(cloudflareMessage(error))
    else toast.success(t("connected"))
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
  const available = expired ? [] : (zones.data ?? [])
  const tab =
    search.tab && search.tab !== "connection" ? search.tab : "applications"
  const managing = search.manage === true || search.tab === "connection"
  const manage = (open: boolean) =>
    void navigate({
      search: { tab, ...(open ? { manage: true } : {}) },
      replace: !open,
    })
  const manageButton = React.useRef<HTMLButtonElement>(null)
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
  const summary = expired ? (
    t("details.expired")
  ) : refused ? (
    t("client.refusedTitle")
  ) : available.length ? (
    t("summary", {
      count: available.length,
      account: accounts.map((a) => a.label).join(", "),
    })
  ) : zones.isLoading ? (
    <span
      aria-busy="true"
      className="inline-block h-4 w-56 max-w-full skeleton-surface rounded-md align-middle"
    />
  ) : undefined
  return (
    <ShellPage
      title={t("title")}
      {...(summary ? { description: summary } : {})}
      actions={
        <Button
          ref={manageButton}
          type="button"
          size="sm"
          variant="outline"
          onClick={() => manage(true)}
        >
          {t("manageTitle")}
        </Button>
      }
    >
      <Problem error={search.error} />
      {expired ? (
        <AccessNotice message={t("oauth.expired")}>
          <Button type="button" size="sm" onClick={() => manage(true)}>
            {t("oauth.reconnect")}
          </Button>
        </AccessNotice>
      ) : refused ? (
        <AccessNotice
          message={t(
            connection.client.canManage
              ? "client.refused"
              : "client.refusedWait"
          )}
        >
          <Button
            type="button"
            size="sm"
            variant="outline"
            loading={zones.isFetching}
            onClick={() => void retry()}
          >
            {t("common:retry")}
          </Button>
          {connection.client.canManage && (
            <OAuthClientDialog repair>
              <Button type="button" size="sm">
                {t("client.repair")}
              </Button>
            </OAuthClientDialog>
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
          void navigate({ search: { tab: value as Section } })
        }
        className="flex min-w-0 flex-col gap-4"
      >
        <TabsList aria-label={t("title")}>
          {sections.map((s) => (
            <TabsTrigger key={s} value={s}>
              {t("tabs." + s)}
            </TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value="applications">
          <ApplicationsPanel org={orgSlug} zones={available} />
        </TabsContent>
        <TabsContent value="dns" className="space-y-4">
          {zones.isLoading ? (
            <Skeleton aria-busy="true" className="h-40" />
          ) : zone ? (
            <>
              <ZoneSelector
                zone={zone}
                zones={available}
                setZone={setSelected}
                refresh={zones.refetch}
              />
              <DnsPanel key={zone.id} org={orgSlug} zone={zone} />
            </>
          ) : expired || refused ? (
            <p className="text-sm text-muted-foreground">
              {t(expired ? "oauth.unavailable" : "client.zonesUnavailable")}
            </p>
          ) : (
            !zonesError && (
              <AccessNotice message={t("noZones")}>
                <Button type="button" size="sm" onClick={() => manage(true)}>
                  {t("manageTitle")}
                </Button>
              </AccessNotice>
            )
          )}
        </TabsContent>
        <TabsContent value="tunnels" className="space-y-4">
          {!expired && !allowed("tunnels") && (
            <AccessNotice
              message={t("oauth.missing", {
                feature: t("feature.tunnels.title"),
              })}
            >
              <Button type="button" size="sm" onClick={() => manage(true)}>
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
            key={account}
            org={orgSlug}
            accountId={allowed("tunnels") ? account : ""}
            zones={available.filter((z) => z.accountId === account)}
          />
        </TabsContent>
      </Tabs>
      <RetryDialog
        open={retrying}
        onClose={() => setRetrying(false)}
        opener={retryButton}
      />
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
        opener={manageButton}
      />
    </ShellPage>
  )
}
