// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { useTranslation } from "react-i18next"
import { Button } from "@workspace/ui/components/button"
import { Label } from "@workspace/ui/components/label"
import { Switch } from "@workspace/ui/components/switch"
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
          <div key={name} className="flex justify-between gap-6">
            <dt className="shrink-0 text-muted-foreground">
              {t("details." + name)}
            </dt>
            <dd className="min-w-0 text-right font-medium break-words">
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
          onSaved={() => setEditing(false)}
          onCancel={() => setEditing(false)}
        />
      ) : (
        <Row label={t(stored ? "token.stored" : "token.notStored")}>
          {certificates && stored && (
            <Button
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
            type="button"
            size="sm"
            variant="outline"
            onClick={() => setEditing(true)}
          >
            {t(stored ? "client.replace" : "token.add")}
          </Button>
        </Row>
      )}
      {confirm && (
        <Confirmation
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
  const optional = !!connection.oauth && connection.hasApiToken
  const [confirm, setConfirm] = React.useState(false)
  const [keepToken, setKeepToken] = React.useState(true)
  const remove = useCloudflareAction(org)
  return (
    <div className="rounded-2xl bg-panel p-4">
      <Row label={t("disconnect")} hint={t("disconnectShort")}>
        <Button
          type="button"
          size="sm"
          variant="destructive"
          onClick={() => {
            remove.reset()
            setConfirm(true)
          }}
        >
          {t("disconnect")}
        </Button>
      </Row>
      {confirm && (
        <Confirmation
          title={t("disconnect")}
          description={t("disconnectHint")}
          confirm={t("disconnect")}
          destructive
          pending={remove.isPending}
          error={remove.error}
          onClose={() => setConfirm(false)}
          onConfirm={() =>
            remove.mutate(
              {
                method: "DELETE",
                path:
                  optional && keepToken ? "/connection/oauth" : "/connection",
                success: "disconnected",
              },
              { onSuccess: onDone }
            )
          }
        >
          {optional && (
            <div className="flex items-center gap-3">
              <Switch
                id="cf-keep-token"
                checked={keepToken}
                onCheckedChange={setKeepToken}
                disabled={remove.isPending}
              />
              <Label htmlFor="cf-keep-token">{t("token.keep")}</Label>
            </div>
          )}
        </Confirmation>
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
  opener,
}: {
  org: string
  connection: CloudflareConnection
  /** Cloudflare refuses the OAuth application: no access can be requested. */
  refused: boolean
  zones: Array<CloudflareZone>
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Gets the focus back: the panel can also open from a link. */
  opener: React.RefObject<HTMLButtonElement | null>
}) {
  const { t } = useTranslation("cloudflare")
  const { client, oauth } = connection
  const active = oauth?.status === "active"
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          opener.current?.focus()
        }}
        className="gap-6 overflow-y-auto overscroll-contain rounded-3xl border border-border p-4 data-[side=right]:inset-y-3 data-[side=right]:right-3 data-[side=right]:h-auto data-[side=right]:w-[calc(100%-1.5rem)] data-[side=right]:sm:max-w-md"
      >
        <SheetHeader className="p-1 pr-12">
          <SheetTitle>{t("manageTitle")}</SheetTitle>
          <SheetDescription>{t("manageHint")}</SheetDescription>
        </SheetHeader>
        <Summary connection={connection} zones={zones} />
        {refused ? (
          <div className="rounded-2xl bg-panel p-4">
            <Row
              label={t("client.refusedTitle")}
              hint={t(
                client.canManage ? "client.refused" : "client.refusedWait"
              )}
            />
          </div>
        ) : client.configured ? (
          <Section
            title={t(
              active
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
              submit={t(
                active
                  ? "oauth.update"
                  : oauth
                    ? "oauth.reconnect"
                    : "oauth.continue"
              )}
            />
          </Section>
        ) : (
          oauth && (
            <div className="rounded-2xl bg-panel p-4">
              <Row
                label={t("oauth.reconnect")}
                hint={t(
                  client.canManage
                    ? "welcome.next.prepare"
                    : "welcome.next.wait"
                )}
              />
            </div>
          )
        )}
        <TokenSection org={org} connection={connection} />
        {client.canManage && (
          <div className="rounded-2xl bg-panel p-4">
            <Row label={t("client.instanceTitle")} hint={t("client.shared")}>
              <OAuthClientDialog repair={refused}>
                <Button
                  type="button"
                  size="sm"
                  variant={refused ? "default" : "outline"}
                >
                  {t(
                    refused
                      ? "client.repair"
                      : client.configured
                        ? "client.manage"
                        : "welcome.prepare"
                  )}
                </Button>
              </OAuthClientDialog>
            </Row>
          </div>
        )}
        <DisconnectSection
          org={org}
          connection={connection}
          onDone={() => onOpenChange(false)}
        />
      </SheetContent>
    </Sheet>
  )
}
