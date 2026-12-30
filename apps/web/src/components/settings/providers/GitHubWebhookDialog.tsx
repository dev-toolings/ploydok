// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { useTranslation } from "react-i18next"
import { githubWebhookUrl } from "@ploydok/shared"
import { RiExternalLinkLine } from "@remixicon/react"
import { toast } from "sonner"
import { Button } from "@workspace/ui/components/button"
import { Input } from "@workspace/ui/components/input"
import { Label } from "@workspace/ui/components/label"
import {
  useActivateGitHubAppWebhook,
  useGitHubAppWebhook,
} from "../../../lib/github"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "../../i18n/dialog"
import type { TFunction } from "i18next"
import type { ApiError } from "../../../lib/api"
import type { GitHubAppWebhook } from "@ploydok/shared"
import type { GitHubAppSummary } from "../../../lib/github"

/** Server errors are generic by design: say when GitHub is the one refusing. */
function webhookError(error: ApiError, t: TFunction<"settings">): string {
  return error.code === "GITHUB_WEBHOOK_REFUSED"
    ? t("github.hook.refused")
    : error.message
}

export function GitHubWebhookDialog({
  app,
  open,
  onOpenChange,
}: {
  app: GitHubAppSummary
  open: boolean
  onOpenChange: (open: boolean) => void
}): React.JSX.Element {
  const { t } = useTranslation("settings")
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t("github.hook.title", { app: app.name })}</DialogTitle>
          <DialogDescription>{t("github.hook.description")}</DialogDescription>
        </DialogHeader>
        <WebhookSettings appId={app.id} />
      </DialogContent>
    </Dialog>
  )
}

function WebhookSettings({ appId }: { appId: string }): React.JSX.Element {
  const { t } = useTranslation("settings")
  const webhook = useGitHubAppWebhook(appId)

  if (webhook.data) return <WebhookForm appId={appId} webhook={webhook.data} />
  if (webhook.isError)
    return (
      <div
        role="alert"
        className="space-y-3 rounded-lg bg-panel p-4 text-sm"
      >
        <p className="break-words text-destructive">
          {webhookError(webhook.error, t)}
        </p>
        <Button
          size="sm"
          variant="outline"
          loading={webhook.isFetching}
          onClick={() => void webhook.refetch()}
        >
          {t("github.hook.retry")}
        </Button>
      </div>
    )
  return (
    <p
      role="status"
      className="rounded-lg bg-panel p-4 text-sm text-muted-foreground"
    >
      {t("github.hook.loading")}
    </p>
  )
}

function WebhookForm({
  appId,
  webhook,
}: {
  appId: string
  webhook: GitHubAppWebhook
}): React.JSX.Element {
  const { t, i18n } = useTranslation("settings")
  const activate = useActivateGitHubAppWebhook(appId)
  const [address, setAddress] = React.useState(webhook.url ?? "")
  const id = React.useId()
  const url = githubWebhookUrl(address)
  const invalid = address.trim() !== "" && !url
  const { lastDelivery, missingEvents } = webhook

  return (
    <div className="space-y-4 text-sm">
      <form
        className="space-y-2"
        onSubmit={(event) => {
          event.preventDefault()
          if (!url || activate.isPending) return
          activate.mutate(url, {
            onSuccess: () => toast.success(t("github.hook.saved")),
          })
        }}
      >
        <Label htmlFor={id}>{t("github.hook.address")}</Label>
        <Input
          id={id}
          name="webhook-url"
          type="url"
          inputMode="url"
          autoComplete="off"
          spellCheck={false}
          value={address}
          onChange={(event) => setAddress(event.target.value)}
          placeholder={t("github.delivery.placeholder")}
          aria-describedby={`${id}-hint`}
          aria-invalid={invalid}
        />
        <p
          id={`${id}-hint`}
          aria-live="polite"
          className={
            invalid
              ? "text-xs text-destructive"
              : "text-xs text-muted-foreground"
          }
        >
          {invalid ? t("github.delivery.invalid") : t("github.hook.secretHint")}
        </p>
        {activate.isError && (
          <p role="alert" className="text-xs break-words text-destructive">
            {webhookError(activate.error, t)}
          </p>
        )}
        <Button type="submit" loading={activate.isPending} disabled={!url}>
          {webhook.url ? t("github.hook.update") : t("github.hook.activate")}
        </Button>
      </form>

      {webhook.url && (
        <div className="space-y-3 rounded-lg bg-panel p-4">
          <p className="font-medium">{t("github.hook.finish")}</p>
          <ol className="list-decimal space-y-1 pl-5 text-muted-foreground">
            <li>{t("github.hook.stepActive")}</li>
            <li>
              {missingEvents.length > 0
                ? t("github.hook.stepEvents", {
                    events: missingEvents.join(", "),
                  })
                : t("github.hook.eventsReady")}
            </li>
          </ol>
          <Button size="sm" variant="outline" asChild>
            <a href={webhook.settingsUrl} target="_blank" rel="noreferrer">
              {t("github.hook.openSettings")}
              <RiExternalLinkLine aria-hidden="true" />
            </a>
          </Button>
          <p
            className={
              lastDelivery && !lastDelivery.delivered
                ? "text-destructive"
                : "text-muted-foreground"
            }
          >
            {lastDelivery
              ? t(
                  lastDelivery.delivered
                    ? "github.hook.lastDelivered"
                    : "github.hook.lastFailed",
                  {
                    date: new Date(lastDelivery.at).toLocaleString(
                      i18n.resolvedLanguage
                    ),
                  }
                )
              : t("github.hook.noDelivery")}
          </p>
        </div>
      )}
    </div>
  )
}
