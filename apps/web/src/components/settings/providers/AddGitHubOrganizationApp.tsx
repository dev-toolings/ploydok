// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { RiAddLine } from "@remixicon/react"
import { useTranslation } from "react-i18next"
import { Button } from "@workspace/ui/components/button"
import { Input } from "@workspace/ui/components/input"
import { Label } from "@workspace/ui/components/label"
import { useGitHubOrganizationLookup } from "../../../lib/github"
import { GitHubWebhookField, useGitHubWebhook } from "./GitHubWebhookField"

// Same rule as GitHub logins: alphanumerics and single hyphens, 39 max.
const GITHUB_LOGIN_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/

export function AddGitHubOrganizationApp({
  isPending,
  onCreate,
  error,
  onOpenChange,
  initialEnterpriseUrl = "",
  delivery,
}: {
  onOpenChange?: (open: boolean) => void
  initialEnterpriseUrl?: string
  delivery?: ReturnType<typeof useGitHubWebhook>
  isPending: boolean
  onCreate: (
    organization: string,
    baseUrl: string | undefined,
    endpoint: string | null
  ) => void
  error: string | null
}): React.JSX.Element {
  const { t } = useTranslation("settings")
  const [open, setOpen] = React.useState(false)
  const localDelivery = useGitHubWebhook()
  const webhook = delivery ?? localDelivery
  const [organization, setOrganization] = React.useState("")
  const [debounced, setDebounced] = React.useState({ login: "", baseUrl: "" })
  const [enterpriseUrl, setEnterpriseUrl] = React.useState(initialEnterpriseUrl)
  const trimmed = organization.trim()
  const baseUrl = enterpriseUrl.trim()
  const baseUrlValid =
    baseUrl === "" || /^https:\/\/[^/\s]+\.[^/\s]+\/?$/.test(baseUrl)
  const valid = GITHUB_LOGIN_PATTERN.test(trimmed) && baseUrlValid

  React.useEffect(() => {
    // The address is debounced with the login: a lookup must never reach
    // github.com or a half-typed host while the address is being edited.
    const timer = setTimeout(
      () =>
        setDebounced(
          valid ? { login: trimmed, baseUrl } : { login: "", baseUrl: "" }
        ),
      400
    )
    return () => clearTimeout(timer)
  }, [trimmed, baseUrl, valid])

  const lookup = useGitHubOrganizationLookup(debounced.login, debounced.baseUrl)
  const settled =
    valid && debounced.login === trimmed && debounced.baseUrl === baseUrl
  const found =
    settled && lookup.data && !lookup.data.hasApp ? lookup.data : null

  if (!open) {
    return (
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="max-sm:min-h-11"
        disabled={isPending}
        onClick={() => {
          setEnterpriseUrl(initialEnterpriseUrl)
          setOpen(true)
          onOpenChange?.(true)
        }}
      >
        <RiAddLine aria-hidden="true" />
        {t("github.orgApp.open")}
      </Button>
    )
  }

  return (
    <form
      className="w-full space-y-3"
      noValidate
      onSubmit={(event) => {
        event.preventDefault()
        if (found && !isPending && webhook.valid) {
          onCreate(found.login, baseUrl || undefined, webhook.endpoint)
        }
      }}
    >
      <div className="space-y-1">
        <p className="text-sm font-medium">{t("github.orgApp.title")}</p>
        <p className="text-xs text-muted-foreground">
          {t("github.orgApp.hint")}
        </p>
      </div>
      <div className="space-y-1">
        <Label htmlFor="github-org-app-login">{t("github.orgApp.label")}</Label>
        <Input
          id="github-org-app-login"
          value={organization}
          onChange={(event) => setOrganization(event.target.value)}
          placeholder={t("github.orgApp.placeholder")}
          autoComplete="off"
          autoFocus
          disabled={isPending}
          spellCheck={false}
        />
      </div>
      <div className="space-y-1">
        <Label htmlFor="github-org-app-enterprise">
          {t("github.enterpriseUrl")}
        </Label>
        <Input
          id="github-org-app-enterprise"
          type="url"
          inputMode="url"
          value={enterpriseUrl}
          onChange={(event) => setEnterpriseUrl(event.target.value)}
          placeholder="https://github.example.com"
          autoComplete="off"
          spellCheck={false}
          disabled={isPending}
          aria-invalid={!baseUrlValid}
        />
      </div>
      <GitHubWebhookField state={webhook} disabled={isPending} />
      <div className="min-h-10 text-sm" aria-live="polite">
        {!baseUrlValid ? (
          <p className="text-destructive">{t("github.enterpriseUrlInvalid")}</p>
        ) : trimmed && !valid ? (
          <p className="text-destructive">{t("github.orgApp.invalid")}</p>
        ) : !settled || lookup.isFetching ? (
          trimmed ? (
            <p className="text-muted-foreground">
              {t("github.orgApp.checking")}
            </p>
          ) : null
        ) : lookup.error ? (
          <p className="text-destructive">
            {lookup.error.status === 404
              ? t("github.orgApp.notFound", { login: trimmed })
              : t("github.orgApp.lookupFailed")}
          </p>
        ) : lookup.data?.hasApp ? (
          <p className="text-muted-foreground">
            {t("github.orgApp.alreadyConnected", { login: lookup.data.login })}
          </p>
        ) : found ? (
          <div className="flex items-center gap-3">
            {found.avatarUrl ? (
              <img
                src={found.avatarUrl}
                alt=""
                className="size-10 rounded-full"
              />
            ) : null}
            <div className="min-w-0">
              <p className="truncate font-medium">
                {found.name ?? found.login}
              </p>
              <p className="truncate text-xs text-muted-foreground">
                @{found.login}
              </p>
            </div>
          </div>
        ) : null}
      </div>
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={isPending}
          onClick={() => {
            setOpen(false)
            onOpenChange?.(false)
            setOrganization("")
          }}
        >
          {t("common:cancel")}
        </Button>
        <Button
          type="submit"
          size="sm"
          disabled={!found || !webhook.valid}
          loading={isPending}
          className="h-auto min-h-8 whitespace-normal max-sm:min-h-11"
        >
          {isPending
            ? t("github.orgApp.redirecting")
            : t("github.orgApp.create")}
        </Button>
      </div>
      {error && (
        <p className="text-sm text-destructive" role="alert">
          {error}
        </p>
      )}
    </form>
  )
}
