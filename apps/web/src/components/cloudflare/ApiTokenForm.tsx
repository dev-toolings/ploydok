// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { useTranslation } from "react-i18next"
import { RiArrowRightUpLine, RiShieldCheckLine } from "@remixicon/react"
import { CloudflareConnectionSchema } from "@ploydok/shared"
import { Button } from "@workspace/ui/components/button"
import { useCloudflareAction } from "../../lib/cloudflare"
import { Problem, TextField } from "./Controls"
import type { CloudflareZone } from "@ploydok/shared"

/** Checks what the token reaches first. Saving is a second, explicit step. */
export function ApiTokenForm({
  org,
  replace,
  onSaved,
  onCancel,
}: {
  org: string
  replace: boolean
  onSaved?: () => void
  onCancel?: () => void
}) {
  const { t } = useTranslation(["cloudflare", "common"])
  const [token, setToken] = React.useState("")
  const [account, setAccount] = React.useState("")
  const check = useCloudflareAction<{ zones: Array<CloudflareZone> }>(org)
  const save = useCloudflareAction(org)
  const credentials = CloudflareConnectionSchema.safeParse({
    api_token: token,
    account_id: account.trim() || undefined,
  })
  const issues = credentials.error?.issues
  const checked = check.data?.zones
  const working = save.isPending || check.isPending
  const edit = (set: (value: string) => void) => (value: string) => {
    set(value)
    check.reset()
    save.reset()
  }
  const submit = (event: React.FormEvent) => {
    event.preventDefault()
    if (!credentials.success || working) return
    const request = { path: "/connection", body: credentials.data }
    if (!checked) {
      check.mutate({ ...request, method: "POST" })
      return
    }
    save.mutate(
      { ...request, method: "PUT", success: "token.stored" },
      {
        onSuccess: () => {
          edit(setToken)("")
          onSaved?.()
        },
      }
    )
  }
  return (
    <form className="max-w-xl space-y-4" onSubmit={submit}>
      <TextField
        label={t("apiToken")}
        type="password"
        autoComplete="new-password"
        value={token}
        required
        disabled={working}
        name="api_token"
        className="max-sm:h-11"
        error={
          token && issues?.some((issue) => issue.path[0] === "api_token")
            ? t("onboarding.invalidToken")
            : undefined
        }
        hint={t("tokenHint")}
        onChange={(event) => edit(setToken)(event.target.value)}
      />
      <TextField
        label={t("accountId")}
        autoComplete="off"
        disabled={working}
        name="account_id"
        className="max-sm:h-11"
        spellCheck={false}
        error={
          issues?.some((issue) => issue.path[0] === "account_id")
            ? t("onboarding.invalidAccount")
            : undefined
        }
        value={account}
        hint={t("accountHint")}
        onChange={(event) => edit(setAccount)(event.target.value)}
      />
      {checked && (
        <div
          className="space-y-2 rounded-lg bg-panel-inset p-3 text-sm"
          role="status"
        >
          <p className="flex items-center gap-2 font-medium">
            <RiShieldCheckLine className="size-4" aria-hidden="true" />
            {t("checked", { count: checked.length })}
          </p>
          <p className="text-xs break-words text-muted-foreground">
            {checked.map((zone) => zone.name).join(", ")}
          </p>
        </div>
      )}
      <Problem error={check.error ?? save.error} />
      <div className="flex flex-wrap items-center gap-2 [&>*]:h-auto [&>*]:min-h-8 [&>*]:max-w-full [&>*]:whitespace-normal max-sm:[&>*]:min-h-11">
        <Button type="submit" disabled={!credentials.success} loading={working}>
          {t(checked ? (replace ? "replace" : "saveToken") : "testConnection")}
        </Button>
        {onCancel && (
          <Button
            type="button"
            variant="outline"
            disabled={working}
            onClick={onCancel}
          >
            {t("common:cancel")}
          </Button>
        )}
        <Button asChild variant="ghost">
          <a
            href="https://dash.cloudflare.com/profile/api-tokens"
            target="_blank"
            rel="noopener noreferrer"
          >
            {t("createToken")} <RiArrowRightUpLine aria-hidden="true" />
          </a>
        </Button>
      </div>
    </form>
  )
}
