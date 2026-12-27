// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { RiQuestionLine } from "@remixicon/react"
import { useTranslation } from "react-i18next"
import { Button } from "@workspace/ui/components/button"
import { Input } from "@workspace/ui/components/input"
import { Label } from "@workspace/ui/components/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@workspace/ui/components/select"
import { Textarea } from "@workspace/ui/components/textarea"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "../../i18n/dialog"
import { useImportGitHubApp } from "../../../lib/github"
import { apiBaseUrl } from "../../../lib/api/base"
import { AddGitHubOrganizationApp } from "./AddGitHubOrganizationApp"
import type { GitHubAppSummary, ImportGitHubAppPayload } from "../../../lib/github"

interface GitHubAppSetupCardProps {
  isPending?: boolean
  onCreate?: (organization?: string, baseUrl?: string) => void
  onImported: () => void
  error?: string | null
  mode?: "setup" | "reconnect"
  registeredApps?: Array<GitHubAppSummary>
  compact?: boolean
}

/**
 * Instance-level GitHub App setup: create one through the manifest flow, or
 * reconnect an existing App. Shared by settings and onboarding.
 */
export function GitHubAppSetupCard({
  isPending,
  onCreate,
  onImported,
  error,
  mode = "setup",
  registeredApps,
  compact = false,
}: GitHubAppSetupCardProps): React.JSX.Element {
  const { t } = useTranslation("settings")
  const importApp = useImportGitHubApp()
  const importFormId = React.useId()
  const appSelectId = React.useId()
  const enterpriseErrorId = React.useId()
  const [enterpriseUrl, setEnterpriseUrl] = React.useState("")
  const [enterpriseUrlInvalid, setEnterpriseUrlInvalid] = React.useState(false)
  const handleCreate = (): void => {
    const baseUrl = enterpriseUrl.trim()
    // The API holds the full rule; this only catches the obvious typo early.
    if (baseUrl && !/^https:\/\/[^/\s]+\.[^/\s]+\/?$/.test(baseUrl)) {
      setEnterpriseUrlInvalid(true)
      return
    }
    onCreate?.(undefined, baseUrl || undefined)
  }
  const [selectedAppId, setSelectedAppId] = React.useState("")
  const registeredApp =
    registeredApps?.length === 1
      ? registeredApps[0]
      : registeredApps?.find((app) => app.id === selectedAppId)
  const [organizationOpen, setOrganizationOpen] = React.useState(false)
  const [showImport, setShowImport] = React.useState(mode === "reconnect")
  const [form, setForm] = React.useState<ImportGitHubAppPayload>({
    appId: "",
    clientId: "",
    clientSecret: "",
    privateKey: "",
    webhookSecret: "",
    slug: "",
    name: "",
  })
  const importError = importApp.error
    ? t(`errors:codes.${importApp.error.code}`, {
        defaultValue: importApp.error.message,
      })
    : null
  const reconnectUrls = useReconnectUrls()
  const appId = (registeredApps ? registeredApp?.app_id ?? "" : form.appId).trim()
  const slug = (registeredApps ? registeredApp?.slug ?? "" : form.slug).trim()
  const name = (registeredApps ? registeredApp?.name ?? "" : form.name).trim()
  const canImport = Boolean(
    appId &&
    form.clientId.trim() &&
    form.clientSecret.trim() &&
    form.privateKey.trim() &&
    slug &&
    name
  )

  const updateField =
    (key: keyof ImportGitHubAppPayload) =>
    (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      setForm((current) => ({ ...current, [key]: event.target.value }))
    }

  async function handleImport(
    event: React.FormEvent<HTMLFormElement>
  ): Promise<void> {
    event.preventDefault()
    if (!canImport || importApp.isPending) return
    try {
      await importApp.mutateAsync({
        ...form,
        appId,
        clientId: form.clientId.trim(),
        slug,
        name,
        clientSecret: form.clientSecret.trim(),
        privateKey: form.privateKey.trim(),
        webhookSecret: form.webhookSecret?.trim() ?? "",
        ...(mode === "setup" && enterpriseUrl.trim()
          ? { baseUrl: enterpriseUrl.trim() }
          : {}),
      })
      onImported()
    } catch {
      // Keep the entered values so the user can correct or retry the request.
    }
  }

  return (
    <div className="flex flex-col items-start gap-4">
      {!compact && !registeredApps && (
        <div className="flex items-center gap-3">
          <div className="flex size-10 items-center justify-center rounded-full bg-muted">
            <GitHubIcon className="size-5 text-muted-foreground" />
          </div>
          <div>
            <p className="text-sm font-medium">
              {mode === "reconnect"
                ? t("github.reconnectTitle")
                : t("github.notConfigured")}
            </p>
            <p className="text-xs text-muted-foreground">
              {mode === "reconnect"
                ? t("github.reconnectHint")
                : t("github.notConfiguredHint")}
            </p>
          </div>
        </div>
      )}
      {compact && mode === "setup" && (
        <p className="text-sm text-muted-foreground">
          {t("github.notConfiguredHint")}
        </p>
      )}
      {error && !organizationOpen && (
        <p className="text-sm text-destructive" role="alert">
          {error}
        </p>
      )}
      {mode === "setup" && !showImport && onCreate && (
        <div className="flex w-full flex-wrap items-center gap-2">
          {!organizationOpen && (
            <Button
              type="button"
              onClick={handleCreate}
              size="sm"
              loading={isPending}
              className="max-sm:min-h-11"
            >
              {isPending ? t("github.redirecting") : t("github.createApp")}
            </Button>
          )}
          <AddGitHubOrganizationApp
            onCreate={onCreate}
            isPending={Boolean(isPending)}
            error={error ?? null}
            onOpenChange={setOrganizationOpen}
            initialEnterpriseUrl={enterpriseUrl}
          />
        </div>
      )}
      {mode === "setup" && !organizationOpen && (
        <label className="flex w-full max-w-md flex-col gap-1.5 text-xs font-medium">
          {t("github.enterpriseUrl")}
          <Input
            type="url"
            name="github-enterprise-url"
            autoComplete="off"
            inputMode="url"
            placeholder="https://github.example.com"
            value={enterpriseUrl}
            onChange={(event) => {
              setEnterpriseUrl(event.target.value)
              setEnterpriseUrlInvalid(false)
            }}
            disabled={isPending || importApp.isPending}
            aria-invalid={enterpriseUrlInvalid}
            aria-describedby={enterpriseErrorId}
          />
          <span
            id={enterpriseErrorId}
            role={enterpriseUrlInvalid ? "alert" : undefined}
            className={
              enterpriseUrlInvalid
                ? "font-normal text-destructive"
                : "font-normal text-muted-foreground"
            }
          >
            {enterpriseUrlInvalid
              ? t("github.enterpriseUrlInvalid")
              : t("github.enterpriseUrlHint")}
          </span>
        </label>
      )}
      {!organizationOpen && (
        <div className="flex w-full flex-wrap items-center gap-2">
          {mode === "setup" && (
            <Button
              type="button"
              variant="link"
              onClick={() => setShowImport((value) => !value)}
              size="sm"
              aria-expanded={showImport}
              aria-controls={showImport ? importFormId : undefined}
              disabled={isPending || importApp.isPending}
              className="px-0 text-muted-foreground max-sm:min-h-11"
            >
              {showImport ? t("common:cancel") : t("github.reconnectExisting")}
            </Button>
          )}
          {showImport && (
            <ReconnectGuide
              appSlug={slug}
              apiOrigin={reconnectUrls.apiOrigin}
              webOrigin={reconnectUrls.webOrigin}
            />
          )}
        </div>
      )}
      {showImport && (
        <form
          id={importFormId}
          className="grid w-full gap-3 border-t border-border pt-4 md:grid-cols-2"
          onSubmit={(event) => void handleImport(event)}
        >
          {registeredApps && registeredApps.length > 1 && (
            <div className="flex flex-col gap-1.5 md:col-span-2">
              <Label htmlFor={appSelectId}>{t("github.appTitle")}</Label>
              <Select
                value={selectedAppId}
                disabled={importApp.isPending}
                onValueChange={(id) => {
                  setSelectedAppId(id)
                  setForm((current) => ({
                    ...current,
                    clientId: "",
                    clientSecret: "",
                    privateKey: "",
                    webhookSecret: "",
                  }))
                  importApp.reset()
                }}
              >
                <SelectTrigger id={appSelectId} className="w-full">
                  <SelectValue placeholder={t("github.selectAppToReconnect")} />
                </SelectTrigger>
                <SelectContent>
                  {registeredApps.map((app) => (
                    <SelectItem key={app.id} value={app.id}>
                      {app.name} ({app.app_id})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}
          <label className="flex flex-col gap-1.5 text-xs font-medium">
            {t("github.appId")}
            <Input
              value={registeredApps ? appId : form.appId}
              onChange={updateField("appId")}
              readOnly={registeredApps !== undefined}
              inputMode="numeric"
            />
          </label>
          <label className="flex flex-col gap-1.5 text-xs font-medium">
            {t("github.clientId")}
            <Input value={form.clientId} onChange={updateField("clientId")} />
          </label>
          <label className="flex flex-col gap-1.5 text-xs font-medium">
            {t("github.appSlug")}
            <Input
              value={registeredApps ? slug : form.slug}
              onChange={updateField("slug")}
              readOnly={registeredApps !== undefined}
              placeholder="ploydok-local"
            />
          </label>
          <label className="flex flex-col gap-1.5 text-xs font-medium">
            {t("github.appNameShort")}
            <Input
              value={registeredApps ? name : form.name}
              onChange={updateField("name")}
              readOnly={registeredApps !== undefined}
              placeholder="Ploydok Local"
            />
          </label>
          <label className="flex flex-col gap-1.5 text-xs font-medium md:col-span-2">
            {t("github.clientSecret")}
            <Input
              value={form.clientSecret}
              onChange={updateField("clientSecret")}
              type="password"
              autoComplete="off"
            />
          </label>
          <label className="flex flex-col gap-1.5 text-xs font-medium md:col-span-2">
            {t("github.privateKeyShort")}
            <Textarea
              value={form.privateKey}
              onChange={updateField("privateKey")}
              rows={7}
              autoComplete="off"
              placeholder="-----BEGIN RSA PRIVATE KEY-----"
            />
          </label>
          <label className="flex flex-col gap-1.5 text-xs font-medium md:col-span-2">
            {t("github.webhookSecret")}
            <Input
              value={form.webhookSecret}
              onChange={updateField("webhookSecret")}
              type="password"
              autoComplete="off"
              placeholder={t("github.webhookOptional")}
            />
          </label>
          {importError && (
            <p className="text-sm text-destructive md:col-span-2" role="alert">
              {importError}
            </p>
          )}
          <div className="flex justify-end md:col-span-2">
            <Button
              size="sm"
              type="submit"
              loading={importApp.isPending}
              disabled={!canImport}
            >
              {importApp.isPending
                ? t("github.reconnecting")
                : t("github.saveExisting")}
            </Button>
          </div>
        </form>
      )}
    </div>
  )
}

function useReconnectUrls(): { apiOrigin: string; webOrigin: string } {
  const [origins, setOrigins] = React.useState({
    apiOrigin: "https://<your-ploydok-api>",
    webOrigin: "https://<your-ploydok-instance>",
  })

  React.useEffect(() => {
    const base = apiBaseUrl().replace(/\/$/, "")
    const webOrigin = window.location.origin
    setOrigins({
      apiOrigin: /^https?:\/\//.test(base) ? base : webOrigin,
      webOrigin,
    })
  }, [])

  return origins
}

function ReconnectGuide({
  appSlug,
  apiOrigin,
  webOrigin,
}: {
  appSlug: string
  apiOrigin: string
  webOrigin: string
}): React.JSX.Element {
  const { t } = useTranslation("settings")
  const appSettingsUrl = appSlug
    ? `https://github.com/settings/apps/${encodeURIComponent(appSlug)}`
    : "https://github.com/settings/apps"
  const callbackUrl = `${apiOrigin}/github/app/callback`
  const setupUrl = `${apiOrigin}/github/app/setup`
  const webhookUrl = `${apiOrigin}/github/webhook`

  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="max-sm:min-h-11 sm:ml-auto"
        >
          <RiQuestionLine aria-hidden="true" />
          {t("github.help")}
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{t("github.howToReconnectTitle")}</DialogTitle>
          <DialogDescription>
            {t("github.howToReconnectHint")}
          </DialogDescription>
        </DialogHeader>

        <ol className="list-decimal space-y-4 pl-5 text-sm leading-5">
          <li className="space-y-2">
            <p className="font-medium">{t("github.guideStep1Title")}</p>
            <p className="text-muted-foreground">
              {t("github.guideStep1Body")}
            </p>
            <div className="flex flex-wrap gap-x-4 gap-y-1">
              <a
                href={appSettingsUrl}
                target="_blank"
                rel="noreferrer"
                className="font-medium text-primary underline-offset-2 hover:underline"
              >
                {t("github.openPersonalSettings")}
              </a>
              <a
                href="https://github.com/settings/organizations"
                target="_blank"
                rel="noreferrer"
                className="font-medium text-primary underline-offset-2 hover:underline"
              >
                {t("github.chooseOrg")}
              </a>
            </div>
          </li>

          <li className="space-y-2">
            <p className="font-medium">{t("github.guideStep3Title")}</p>
            <ul className="list-disc space-y-1 pl-4 text-muted-foreground">
              <li>{t("github.guideStep3AppId")}</li>
              <li>{t("github.guideStep3Secret")}</li>
              <li>{t("github.guideStep3Key")}</li>
              <li>{t("github.guideStep3Webhook")}</li>
            </ul>
          </li>

          <li className="space-y-2">
            <p className="font-medium">{t("github.guideSaveTitle")}</p>
            <p className="text-muted-foreground">{t("github.guideSaveBody")}</p>
          </li>
        </ol>

        <details className="rounded-lg border border-border px-3 py-2">
          <summary className="cursor-pointer font-medium">
            {t("github.guideStep2Title")}
          </summary>
          <div className="mt-2 space-y-2">
            <p className="text-muted-foreground">
              {t("github.guideStep2Body")}
            </p>
            <dl className="grid gap-2 rounded-md bg-muted/50 p-3">
              <GuideValue label={t("github.homepageUrl")} value={webOrigin} />
              <GuideValue label={t("github.callbackUrl")} value={callbackUrl} />
              <GuideValue label={t("github.setupUrl")} value={setupUrl} />
              <GuideValue label={t("github.webhookUrl")} value={webhookUrl} />
            </dl>
            {apiOrigin.includes("localhost") ||
            apiOrigin.includes("127.0.0.1") ? (
              <p className="text-muted-foreground">
                {t("github.localhostHint")}
              </p>
            ) : null}
          </div>
        </details>
      </DialogContent>
    </Dialog>
  )
}

function GuideValue({
  label,
  value,
}: {
  label: string
  value: string
}): React.JSX.Element {
  return (
    <div className="grid gap-0.5 sm:grid-cols-[110px_minmax(0,1fr)] sm:gap-3">
      <dt className="font-medium text-muted-foreground">{label}</dt>
      <dd className="font-mono text-[11px] break-all select-all">{value}</dd>
    </div>
  )
}

export function GitHubIcon({
  className,
}: {
  className?: string
}): React.JSX.Element {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      fill="currentColor"
      className={className}
      aria-hidden="true"
    >
      <path d="M12 0C5.37 0 0 5.37 0 12c0 5.31 3.435 9.795 8.205 11.385.6.105.825-.255.825-.57 0-.285-.015-1.23-.015-2.235-3.015.555-3.795-.735-4.035-1.41-.135-.345-.72-1.41-1.23-1.695-.42-.225-1.02-.78-.015-.795.945-.015 1.62.87 1.845 1.23 1.08 1.815 2.805 1.305 3.495.99.105-.78.42-1.305.765-1.605-2.67-.3-5.46-1.335-5.46-5.925 0-1.305.465-2.385 1.23-3.225-.12-.3-.54-1.53.12-3.18 0 0 1.005-.315 3.3 1.23.96-.27 1.98-.405 3-.405s2.04.135 3 .405c2.295-1.56 3.3-1.23 3.3-1.23.66 1.65.24 2.88.12 3.18.765.84 1.23 1.905 1.23 3.225 0 4.605-2.805 5.625-5.475 5.925.435.375.81 1.095.81 2.22 0 1.605-.015 2.895-.015 3.3 0 .315.225.69.825.57A12.02 12.02 0 0 0 24 12c0-6.63-5.37-12-12-12z" />
    </svg>
  )
}
