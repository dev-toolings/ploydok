// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { RiCheckLine, RiCodeSSlashLine, RiFileCopyLine } from "@remixicon/react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import { Alert, AlertDescription } from "@workspace/ui/components/alert"
import { Button } from "@workspace/ui/components/button"
import { Skeleton } from "@workspace/ui/components/skeleton"
import { useAppCaddyConfig } from "../../lib/apps"
import { copyToClipboard, notifyCopyFailed } from "../../lib/clipboard"
import { JsonCode } from "../code/JsonCode"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "../i18n/dialog"

function CopyRouteButton({
  value,
  host,
}: {
  value: unknown
  host: string
}): React.JSX.Element {
  const { t } = useTranslation(["apps", "common"])
  const [copied, setCopied] = React.useState(false)

  React.useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 2000)
    return () => clearTimeout(timer)
  }, [copied])

  async function copy(): Promise<void> {
    try {
      await copyToClipboard(JSON.stringify(value, null, 2))
      setCopied(true)
      toast.success(t("common:copied"))
    } catch {
      notifyCopyFailed()
    }
  }

  const Icon = copied ? RiCheckLine : RiFileCopyLine
  return (
    <Button
      type="button"
      variant="outline"
      size="icon-sm"
      className="absolute top-2 right-2"
      aria-label={t("caddyConfig.copy", { host })}
      title={t("common:copy")}
      onClick={() => void copy()}
    >
      <Icon className="size-4" aria-hidden="true" />
    </Button>
  )
}

/** Button and dialog: the routes Caddy serves right now for an app. */
export function CaddyConfigDialog({
  appId,
}: {
  appId: string
}): React.JSX.Element {
  const { t } = useTranslation(["apps", "common"])
  const [open, setOpen] = React.useState(false)
  const { data, error, isFetching, refetch } = useAppCaddyConfig(appId, open)
  const routes = data?.routes ?? []

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button type="button" variant="outline">
          <RiCodeSSlashLine className="size-4" aria-hidden="true" />
          {t("caddyConfig.open")}
        </Button>
      </DialogTrigger>
      <DialogContent className="flex max-h-[calc(100dvh-2rem)] flex-col sm:max-w-3xl">
        <DialogHeader className="pr-8">
          <DialogTitle>{t("caddyConfig.title")}</DialogTitle>
          <DialogDescription>{t("caddyConfig.description")}</DialogDescription>
        </DialogHeader>

        <div
          className="scrollbar-thin min-h-0 space-y-4 overflow-y-auto p-0.5"
          aria-busy={isFetching}
        >
          {error ? (
            <Alert variant="destructive">
              <AlertDescription>{t("caddyConfig.failed")}</AlertDescription>
            </Alert>
          ) : !data ? (
            <Skeleton className="h-64 w-full rounded-xl" />
          ) : routes.length === 0 ? (
            <p className="rounded-xl bg-panel p-4 text-sm text-muted-foreground">
              {t("caddyConfig.empty")}
            </p>
          ) : (
            routes.map(({ server, listen, route }) => {
              const hosts =
                route.match?.flatMap((match) => match.host ?? []).join(", ") ??
                ""
              return (
                <section key={`${server}:${route["@id"]}`}>
                  <h3 className="text-sm font-medium break-all">{hosts}</h3>
                  <p className="mb-2 text-xs text-muted-foreground">
                    {t("caddyConfig.listener", {
                      server,
                      ports: listen.join(", "),
                    })}
                  </p>
                  <div className="relative">
                    <JsonCode value={route} label={hosts} className="pr-12" />
                    <CopyRouteButton value={route} host={hosts} />
                  </div>
                </section>
              )
            })
          )}
        </div>

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            onClick={() => setOpen(false)}
          >
            {t("common:close")}
          </Button>
          <Button
            type="button"
            loading={isFetching}
            onClick={() => void refetch()}
          >
            {t("common:refresh")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
