// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { RiRefreshLine } from "@remixicon/react"
import { useTranslation } from "react-i18next"
import {
  Alert,
  AlertDescription,
  AlertTitle,
} from "@workspace/ui/components/alert"
import { Badge } from "@workspace/ui/components/badge"
import { Button } from "@workspace/ui/components/button"
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@workspace/ui/components/card"
import { Label } from "@workspace/ui/components/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@workspace/ui/components/select"
import { Skeleton } from "@workspace/ui/components/skeleton"
import { useUpdateAppSettings } from "../../lib/apps-mutations"
import { useGitHubBranches } from "../../lib/github"
import {
  useGitHubSource,
  useRedeliverGitHubWebhook,
} from "../../lib/github-source"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "../i18n/dialog"
import { RepoSelector } from "./RepoSelector"
import type { AppDetail } from "../../lib/apps"
import type { GitRepo } from "@ploydok/shared"

/** Webhook deliveries GitHub sent for this repository, failed ones included. */
export function GitHubWebhookCard({
  appId,
}: {
  appId: string
}): React.JSX.Element {
  const { t, i18n } = useTranslation(["apps", "common"])
  const { data, isLoading, isFetching, error, refetch } = useGitHubSource(
    appId,
    true
  )
  const redeliver = useRedeliverGitHubWebhook(appId)
  const deliveries = data?.webhook?.deliveries ?? []
  const lastDelivered = deliveries.length > 0 ? deliveries[0].delivered : null

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("github.webhookTitle")}</CardTitle>
        <CardDescription>{t("github.webhookDesc")}</CardDescription>
        <CardAction>
          <div className="flex flex-wrap items-center justify-end gap-2">
            {data?.webhook?.url && lastDelivered !== null ? (
              <Badge
                className={
                  lastDelivered
                    ? "bg-pos-100 text-pos-700 dark:bg-[#192e03]/60 dark:text-[#9ae600]"
                    : "bg-neg-100 text-neg-700 dark:bg-[#4d0218]/60 dark:text-[#ff637e]"
                }
              >
                {t(lastDelivered ? "github.healthy" : "github.failing")}
              </Badge>
            ) : null}
            <Button
              type="button"
              variant="outline"
              size="sm"
              loading={isFetching}
              onClick={() => void refetch()}
            >
              <RiRefreshLine aria-hidden="true" />
              {t("common:refresh")}
            </Button>
          </div>
        </CardAction>
      </CardHeader>
      <CardContent>
        {isLoading ? (
          <div aria-busy="true" className="space-y-2">
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
          </div>
        ) : error ? (
          <Alert variant="destructive">
            <AlertTitle>{t("github.unavailable")}</AlertTitle>
            <AlertDescription>{t("github.unavailableDesc")}</AlertDescription>
          </Alert>
        ) : !data?.webhook ? (
          <GitHubAccessAlert appId={appId} />
        ) : !data.webhook.url ? (
          <Alert>
            <AlertTitle>{t("github.noWebhook")}</AlertTitle>
            <AlertDescription>{t("github.noWebhookDesc")}</AlertDescription>
          </Alert>
        ) : (
          <div className="space-y-3">
            <p className="font-mono text-xs break-all text-muted-foreground">
              {data.webhook.url}
            </p>
            {deliveries.length === 0 ? (
              <p role="status" className="text-sm text-muted-foreground">
                {t("github.noDeliveries")}
              </p>
            ) : (
              <ul className="divide-y divide-border">
                {deliveries.map((delivery) => (
                  <li
                    key={delivery.id}
                    className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-2.5"
                  >
                    <div className="min-w-0">
                      <p className="font-mono text-xs text-foreground">
                        {delivery.event}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        {new Date(delivery.deliveredAt).toLocaleString(
                          i18n.resolvedLanguage,
                          { dateStyle: "medium", timeStyle: "short" }
                        )}
                      </p>
                    </div>
                    <div className="flex items-center gap-3">
                      <span
                        className={
                          delivery.delivered
                            ? "text-xs text-muted-foreground"
                            : "text-xs text-destructive"
                        }
                      >
                        {delivery.delivered
                          ? t("github.delivered")
                          : t("github.notDelivered", {
                              reason: delivery.statusCode ?? delivery.status,
                            })}
                      </span>
                      {delivery.delivered ? null : (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          loading={
                            redeliver.isPending &&
                            redeliver.variables === delivery.id
                          }
                          disabled={redeliver.isPending}
                          onClick={() => redeliver.mutate(delivery.id)}
                        >
                          {t("github.redeliver")}
                        </Button>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  )
}

/** Shown only when GitHub refuses the app its repository or branch. */
export function GitHubAccessAlert({
  appId,
}: {
  appId: string
}): React.JSX.Element | null {
  const { t } = useTranslation("apps")
  const { data } = useGitHubSource(appId, true)
  if (!data || data.access === "ok") return null
  return (
    <Alert variant="destructive">
      <AlertTitle>{t(`github.access.${data.access}.title`)}</AlertTitle>
      <AlertDescription>
        {t(`github.access.${data.access}.description`)}
      </AlertDescription>
    </Alert>
  )
}

export function ChangeGitHubSourceDialog({
  app,
}: {
  app: AppDetail
}): React.JSX.Element {
  const { t } = useTranslation(["apps", "common"])
  const update = useUpdateAppSettings(app.id)
  const [open, setOpen] = React.useState(false)
  // Null keeps the current repository.
  const [picked, setPicked] = React.useState<GitRepo | null>(null)
  const [branch, setBranch] = React.useState(app.branch ?? "")
  const repository = picked?.fullName ?? app.repoFullName
  const branches = useGitHubBranches(
    open ? repository : undefined,
    app.organizationId
  )
  const names = branches.data?.branches.map((item) => item.name) ?? []
  // Picking the same repository again is a change: it links the app to the
  // current installation after the GitHub App was reinstalled.
  const unchanged = picked === null && branch === app.branch

  const changeOpen = (next: boolean) => {
    if (update.isPending) return
    if (next) {
      setPicked(null)
      setBranch(app.branch ?? "")
    }
    setOpen(next)
  }

  const save = async () => {
    try {
      await update.mutateAsync({
        branch,
        ...(picked && {
          repoFullName: picked.fullName,
          ...(picked.installationId && {
            installationId: picked.installationId,
          }),
        }),
      })
      setOpen(false)
    } catch {
      // The mutation already reported it; the choice stays for a retry.
    }
  }

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogTrigger asChild>
        <Button type="button" variant="outline" size="sm">
          {t("github.changeSource")}
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[calc(100dvh-2rem)] grid-cols-1 overflow-y-auto sm:max-w-xl">
        <DialogHeader className="pr-8">
          <DialogTitle>{t("github.changeSource")}</DialogTitle>
          <DialogDescription>{t("github.changeSourceDesc")}</DialogDescription>
        </DialogHeader>
        <RepoSelector
          selected={picked}
          onSelect={(repo) => {
            setPicked(repo)
            setBranch(
              repo.fullName === app.repoFullName
                ? (app.branch ?? repo.defaultBranch)
                : repo.defaultBranch
            )
          }}
          organizationId={app.organizationId}
        />
        <div className="min-w-0 space-y-2">
          <p className="text-sm break-all text-muted-foreground">
            {t("github.selectedRepository", { repository })}
          </p>
          <Label htmlFor="source-branch">{t("create.branch")}</Label>
          {branches.isLoading ? (
            <Skeleton className="h-9 w-full" />
          ) : branches.error || names.length === 0 ? (
            <p role="alert" className="text-sm text-destructive">
              {t("github.branchesUnavailable")}
            </p>
          ) : (
            <Select value={branch} onValueChange={setBranch}>
              <SelectTrigger id="source-branch">
                <SelectValue placeholder={t("create.selectBranch")} />
              </SelectTrigger>
              <SelectContent>
                {names.map((name) => (
                  <SelectItem key={name} value={name}>
                    {name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </div>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            disabled={update.isPending}
            onClick={() => changeOpen(false)}
          >
            {t("common:cancel")}
          </Button>
          <Button
            type="button"
            loading={update.isPending}
            disabled={unchanged || !names.includes(branch)}
            onClick={() => void save()}
          >
            {t("common:save")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
