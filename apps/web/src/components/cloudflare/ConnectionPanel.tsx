// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { useTranslation } from "react-i18next"
import { RiArrowRightUpLine, RiShieldCheckLine } from "@remixicon/react"
import { CloudflareConnectionSchema } from "@ploydok/shared"
import { Badge } from "@workspace/ui/components/badge"
import { Button } from "@workspace/ui/components/button"
import { useCloudflareAction } from "../../lib/cloudflare"
import { ShellPanel } from "../layout/AppShell"
import { Confirmation, Problem, TextField } from "./Controls"
import type { CloudflareZone } from "@ploydok/shared"

export function ConnectionPanel({
  org,
  connected,
  accountId,
  zones,
}: {
  org: string
  connected: boolean
  accountId: string | null
  zones: Array<CloudflareZone>
}) {
  const { t } = useTranslation("cloudflare")
  const [token, setToken] = React.useState("")
  const [account, setAccount] = React.useState(accountId ?? "")
  const [confirm, setConfirm] = React.useState(false)
  const check = useCloudflareAction<{ zones: Array<CloudflareZone> }>(org)
  const save = useCloudflareAction(org)
  const credentials = CloudflareConnectionSchema.safeParse({
    api_token: token,
    account_id: account.trim() || undefined,
  })
  const checked = check.data?.zones
  const working = save.isPending || check.isPending
  const submit = (event: React.FormEvent) => {
    event.preventDefault()
    if (!credentials.success || working) return
    if (!checked) {
      check.mutate({
        method: "POST",
        path: "/connection",
        body: credentials.data,
      })
      return
    }
    save.mutate(
      {
        method: "PUT",
        path: "/connection",
        body: credentials.data,
        success: "connected",
      },
      {
        onSuccess: () => {
          setToken("")
          check.reset()
          save.reset()
        },
      }
    )
  }
  return (
    <div className="grid min-w-0 gap-4 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
      <ShellPanel
        title={connected ? t("connectionActive") : t("connect")}
        description={connected ? t("changeConnection") : t("connectionHint")}
        action={
          connected && (
            <Badge variant="outline">
              {t("zoneCount", { count: zones.length })}
            </Badge>
          )
        }
      >
        <form className="space-y-4" onSubmit={submit}>
          <TextField
            label={t("apiToken")}
            type="password"
            autoComplete="new-password"
            value={token}
            required
            disabled={working}
            minLength={20}
            maxLength={512}
            hint={t("tokenHint")}
            onChange={(event) => {
              setToken(event.target.value)
              check.reset()
              save.reset()
            }}
          />
          <TextField
            label={t("accountId")}
            autoComplete="off"
            disabled={working}
            value={account}
            hint={t("accountHint")}
            onChange={(event) => {
              setAccount(event.target.value)
              check.reset()
              save.reset()
            }}
          />
          {(token || account) && !credentials.success && token && (
            <p role="alert" className="text-sm text-destructive">
              {t("invalidCredentials")}
            </p>
          )}
          {checked && (
            <div
              className="space-y-2 rounded-lg bg-panel-inset p-3 text-sm"
              role="status"
            >
              <div className="flex items-center gap-2 font-medium">
                <RiShieldCheckLine className="size-4" aria-hidden="true" />
                {t("checked", { count: checked.length })}
              </div>
              <p className="text-xs break-words text-muted-foreground">
                {checked.map((z) => z.name).join(", ")}
              </p>
            </div>
          )}
          <Problem error={check.error ?? save.error} />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Button
              type="submit"
              disabled={!credentials.success}
              loading={check.isPending || (save.isPending && !confirm)}
            >
              {checked
                ? t(connected ? "replace" : "connect")
                : t("testConnection")}
            </Button>
            {connected && (
              <Button
                type="button"
                variant="outline"
                disabled={working}
                onClick={() => {
                  save.reset()
                  setConfirm(true)
                }}
              >
                {t("disconnect")}
              </Button>
            )}
          </div>
        </form>
      </ShellPanel>
      <ShellPanel title={t("permissions")} description={t("permissionsHint")}>
        <dl className="divide-y divide-border text-sm">
          {(["dns", "cdn", "tunnels", "access", "r2"] as const).map((item) => (
            <div className="space-y-1 py-3" key={item}>
              <dt className="font-medium">{t("tabs." + item)}</dt>
              <dd className="text-xs leading-5 text-muted-foreground">
                {t("permissionsFor." + item)}
              </dd>
            </div>
          ))}
        </dl>
        <Button asChild variant="outline" size="sm">
          <a
            href="https://dash.cloudflare.com/profile/api-tokens"
            target="_blank"
            rel="noopener noreferrer"
          >
            {t("createToken")} <RiArrowRightUpLine aria-hidden="true" />
          </a>
        </Button>
      </ShellPanel>
      {confirm && (
        <Confirmation
          title={t("disconnect")}
          description={t("disconnectHint")}
          destructive
          pending={save.isPending}
          error={save.error}
          onClose={() => setConfirm(false)}
          onConfirm={() =>
            save.mutate(
              {
                method: "DELETE",
                path: "/connection",
                success: "disconnected",
              },
              {
                onSuccess: () => {
                  setConfirm(false)
                  setToken("")
                  setAccount("")
                  check.reset()
                },
              }
            )
          }
        />
      )}
    </div>
  )
}
