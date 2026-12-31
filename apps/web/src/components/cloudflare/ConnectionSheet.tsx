// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { useTranslation } from "react-i18next"
import { Button } from "@workspace/ui/components/button"
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@workspace/ui/components/tabs"
import { useCloudflareAction } from "../../lib/cloudflare"
import { useDateFormat } from "../../lib/time-zone"
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "../i18n/sheet"
import { AccessForm } from "./AccessForm"
import { ApiTokenForm } from "./ApiTokenForm"
import { Confirmation } from "./Controls"
import { OAuthClientDialog } from "./OAuthClientDialog"
import { Row, Section } from "./Section"
import type { CloudflareTab } from "../../lib/cloudflare"
import type { CloudflareConnection, CloudflareZone } from "@ploydok/shared"

function Summary({
  connection,
  zones,
}: {
  connection: CloudflareConnection
  zones: Array<CloudflareZone>
}) {
  const { t } = useTranslation("cloudflare")
  const format = useDateFormat()
  const { oauth, accountId } = connection
  const accounts = [
    ...new Set(
      zones.flatMap((zone) => zone.accountName ?? zone.accountId ?? [])
    ),
  ]
  const rows: Array<[string, string]> = [
    ["method", t(oauth ? "details.oauth" : "details.token")],
    ["account", accounts.join(", ") || (accountId ?? "")],
    ["zones", zones.map((zone) => zone.name).join(", ")],
    [
      "authorized",
      oauth
        ? t(oauth.grantedBy ? "details.by" : "details.on", {
            name: oauth.grantedBy,
            date: format.date(oauth.grantedAt),
          })
        : "",
    ],
    ["refreshed", oauth ? format.dateTime(oauth.refreshedAt) : ""],
  ]
  return (
    <dl className="space-y-2.5 rounded-2xl bg-panel p-4 text-sm leading-5">
      {rows
        .filter(([, value]) => value)
        .map(([name, value]) => (
          <div
            key={name}
            className="flex flex-wrap justify-between gap-x-4 gap-y-1"
          >
            <dt className="shrink-0 text-muted-foreground">
              {t("details." + name)}
            </dt>
            <dd className="min-w-0 text-right font-medium [overflow-wrap:anywhere]">
              {value}
            </dd>
          </div>
        ))}
    </dl>
  )
}

/** Next to OAuth, the API token only serves DNS-01 certificates. */
function TokenSection({
  org,
  connection,
}: {
  org: string
  connection: CloudflareConnection
}) {
  const { t } = useTranslation("cloudflare")
  const [editing, setEditing] = React.useState(false)
  const [confirm, setConfirm] = React.useState(false)
  const removeTrigger = React.useRef<HTMLButtonElement>(null)
  const editTrigger = React.useRef<HTMLButtonElement>(null)
  const finishEdit = () => {
    setEditing(false)
    requestAnimationFrame(() => editTrigger.current?.focus())
  }
  const remove = useCloudflareAction(org)
  const stored = connection.hasApiToken
  const certificates = !!connection.oauth
  return (
    <Section
      title={t(certificates ? "token.dnsTitle" : "apiToken")}
      hint={t(certificates ? "token.dnsHint" : "token.replaceHint")}
    >
      {editing ? (
        <ApiTokenForm
          org={org}
          replace={stored}
          onSaved={finishEdit}
          onCancel={finishEdit}
        />
      ) : (
        <Row label={t(stored ? "token.stored" : "token.notStored")}>
          {certificates && stored && (
            <Button
              ref={removeTrigger}
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                remove.reset()
                setConfirm(true)
              }}
            >
              {t("client.remove")}
            </Button>
          )}
          <Button
            ref={editTrigger}
            type="button"
            size="sm"
            variant="outline"
            onClick={() => setEditing(true)}
          >
            {t(stored ? "replace" : "token.add")}
          </Button>
        </Row>
      )}
      {confirm && (
        <Confirmation
          returnFocus={removeTrigger}
          title={t("token.remove")}
          description={t("token.removeHint")}
          confirm={t("token.remove")}
          destructive
          pending={remove.isPending}
          error={remove.error}
          onClose={() => setConfirm(false)}
          onConfirm={() =>
            remove.mutate(
              {
                method: "DELETE",
                path: "/connection/token",
                success: "token.removed",
              },
              { onSuccess: () => setConfirm(false) }
            )
          }
        />
      )}
    </Section>
  )
}

function DisconnectSection({
  org,
  connection,
  onDone,
}: {
  org: string
  connection: CloudflareConnection
  onDone: () => void
}) {
  const { t } = useTranslation("cloudflare")
  const [target, setTarget] = React.useState<"oauth" | "all" | null>(null)
  const trigger = React.useRef<HTMLButtonElement>(null)
  const remove = useCloudflareAction(org)
  const keepToken = target === "oauth"
  const ask = (button: HTMLButtonElement, next: "oauth" | "all") => {
    trigger.current = button
    remove.reset()
    setTarget(next)
  }
  return (
    <div className="space-y-4 rounded-2xl bg-panel p-4">
      {connection.oauth && connection.hasApiToken && (
        <Row label={t("workspace.useToken")} hint={t("workspace.useTokenHint")}>
          <Button
            type="button"
            variant="outline"
            onClick={(event) => ask(event.currentTarget, "oauth")}
          >
            {t("workspace.removeOAuth")}
          </Button>
        </Row>
      )}
      <Row label={t("workspace.disconnect")} hint={t("disconnectShort")}>
        <Button
          type="button"
          size="sm"
          variant="destructive"
          onClick={(event) => ask(event.currentTarget, "all")}
        >
          {t("disconnect")}
        </Button>
      </Row>
      {target && (
        <Confirmation
          returnFocus={trigger}
          title={t(keepToken ? "workspace.useToken" : "workspace.disconnect")}
          description={t(keepToken ? "workspace.keepHint" : "disconnectHint")}
          confirm={t(
            keepToken ? "workspace.removeOAuth" : "workspace.removeAll"
          )}
          destructive
          pending={remove.isPending}
          error={remove.error}
          onClose={() => setTarget(null)}
          onConfirm={() =>
            remove.mutate(
              {
                method: "DELETE",
                path: keepToken ? "/connection/oauth" : "/connection",
                success: keepToken ? "workspace.oauthRemoved" : "disconnected",
              },
              { onSuccess: onDone }
            )
          }
        />
      )}
    </div>
  )
}

export function ConnectionSheet({
  org,
  connection,
  refused,
  zones,
  open,
  onOpenChange,
  onReturnFocus,
  requested,
  returnTo,
}: {
  org: string
  connection: CloudflareConnection
  /** Cloudflare refuses the OAuth application: no access can be requested. */
  refused: boolean
  zones: Array<CloudflareZone>
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Gets the focus back: the panel can also open from a link. */
  onReturnFocus: () => void
  requested?: "tunnels"
  returnTo: CloudflareTab
}) {
  const { t } = useTranslation("cloudflare")
  const { client, oauth } = connection
  const active = oauth?.status === "active"
  const canAuthorize = !refused && client.configured
  const showAccess = canAuthorize && (requested || oauth?.status === "expired")
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          onReturnFocus()
        }}
        className="gap-4 rounded-3xl border border-border p-4 data-[side=right]:inset-y-3 data-[side=right]:right-3 data-[side=right]:h-auto data-[side=right]:w-[calc(100%-1.5rem)] data-[side=right]:sm:max-w-md max-sm:[&>[data-slot=sheet-close]]:size-11"
      >
        <SheetHeader className="p-1 pr-12">
          <SheetTitle>{t("manageTitle")}</SheetTitle>
          <SheetDescription>{t("manageHint")}</SheetDescription>
        </SheetHeader>
        <Tabs
          key={String(canAuthorize)}
          defaultValue={showAccess ? "access" : "account"}
          className="min-h-0 gap-4"
        >
          <TabsList
            aria-label={t("manageTitle")}
            className="w-full flex-nowrap"
          >
            <TabsTrigger value="account" className="min-h-9 px-1 text-[13px]">
              {t("details.account")}
            </TabsTrigger>
            {canAuthorize && (
              <TabsTrigger value="access" className="min-h-9 px-1 text-[13px]">
                {t("details.access")}
              </TabsTrigger>
            )}
            <TabsTrigger value="token" className="min-h-9 px-1 text-[13px]">
              {t(oauth ? "workspace.certificates" : "details.token")}
            </TabsTrigger>
          </TabsList>
          <TabsContent
            value="account"
            className="min-h-0 space-y-4 overflow-y-auto overscroll-contain p-1"
          >
            {(refused || (!client.configured && oauth)) && (
              <div className="space-y-3 rounded-2xl bg-panel p-4">
                <p className="font-medium">{t("client.instanceTitle")}</p>
                <p className="text-muted-foreground">
                  {refused
                    ? t(
                        client.canManage
                          ? "client.refused"
                          : "client.refusedWait"
                      )
                    : t(
                        client.canManage
                          ? "welcome.next.prepare"
                          : "welcome.next.wait"
                      )}
                </p>
                {client.canManage && (
                  <OAuthClientDialog repair={refused}>
                    <Button type="button" className="max-sm:min-h-11">
                      {t(refused ? "client.repair" : "welcome.prepare")}
                    </Button>
                  </OAuthClientDialog>
                )}
              </div>
            )}
            <Summary connection={connection} zones={zones} />
            <DisconnectSection
              org={org}
              connection={connection}
              onDone={() => onOpenChange(false)}
            />
          </TabsContent>
          {canAuthorize && (
            <TabsContent
              value="access"
              className="min-h-0 overflow-y-auto overscroll-contain p-1"
            >
              <Section
                title={t(
                  requested
                    ? "workspace.addTunnels"
                    : active
                      ? "details.access"
                      : oauth
                        ? "oauth.reconnect"
                        : "oauth.switchTitle"
                )}
                hint={t(
                  active
                    ? "oauth.editHint"
                    : oauth
                      ? "oauth.expired"
                      : "oauth.switchHint"
                )}
              >
                <AccessForm
                  org={org}
                  initial={oauth?.features ?? ["dns", "cdn", "tunnels"]}
                  requireChange={active}
                  requested={requested}
                  returnTo={returnTo}
                  submit={t(
                    active
                      ? "oauth.update"
                      : oauth
                        ? "oauth.reconnect"
                        : "oauth.continue"
                  )}
                />
              </Section>
            </TabsContent>
          )}
          <TabsContent
            value="token"
            className="min-h-0 overflow-y-auto overscroll-contain p-1"
          >
            <TokenSection org={org} connection={connection} />
          </TabsContent>
        </Tabs>
      </SheetContent>
    </Sheet>
  )
}
