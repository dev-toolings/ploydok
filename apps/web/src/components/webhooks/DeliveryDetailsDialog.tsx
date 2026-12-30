// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { useParams } from "@tanstack/react-router"
import { RiArrowRightUpLine, RiRestartLine } from "@remixicon/react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import { Button } from "@workspace/ui/components/button"
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@workspace/ui/components/field"
import { Input } from "@workspace/ui/components/input"
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@workspace/ui/components/tabs"
import { appDeploymentPath } from "../../lib/organizations"
import { replayDelivery } from "../../lib/webhooks"
import { JsonCode } from "../code/JsonCode"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../i18n/dialog"
import { TILE } from "../monitoring/surface"
import { CommitMessage } from "./CommitMessage"
import { DecisionBadge } from "./DecisionBadge"
import type { ApiError } from "../../lib/api"
import type { WebhookDelivery } from "../../lib/webhooks"

interface DeliveryDetailsDialogProps {
  delivery: WebhookDelivery | null
  appId: string
  open: boolean
  onOpenChange: (open: boolean) => void
  onDeliveryReplayed?: (newDeliveryId: string) => void
}

function ReplayTotpDialog({
  open,
  onOpenChange,
  appId,
  deliveryId,
  onReplayed,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  appId: string
  deliveryId: string
  onReplayed: (newDeliveryId: string) => void
}): React.JSX.Element {
  const { t } = useTranslation(["workspace", "common"])
  const [totpCode, setTotpCode] = React.useState("")
  const [pending, setPending] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)

  React.useEffect(() => {
    if (!open) return
    setTotpCode("")
    setPending(false)
    setError(null)
  }, [open])

  const handleReplay = async (): Promise<void> => {
    if (totpCode.length !== 6) {
      setError(t("deliveries.totpRequired"))
      return
    }
    setError(null)
    setPending(true)
    try {
      const result = await replayDelivery(appId, deliveryId, totpCode)
      onOpenChange(false)
      onReplayed(result.delivery_id)
      toast.success(t("deliveries.replayed"))
    } catch (err) {
      const apiErr = err as ApiError
      if (apiErr.code === "replay_limit_reached") {
        setError(t("deliveries.replayLimit"))
      } else if (apiErr.code === "replay_payload_missing") {
        setError(t("deliveries.payloadExpired"))
      } else {
        setError(apiErr.message || t("deliveries.replayFailed"))
      }
    } finally {
      setPending(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t("deliveries.confirmRedeliver")}</DialogTitle>
          <DialogDescription className="leading-6">
            {t("deliveries.confirmRedeliverHint")}
          </DialogDescription>
        </DialogHeader>

        <FieldGroup>
          <Field data-invalid={Boolean(error)}>
            <FieldContent className="gap-1">
              <FieldLabel htmlFor="replay-totp-code">
                {t("deliveries.totpLabel")}
              </FieldLabel>
              <FieldDescription>{t("deliveries.totpHint")}</FieldDescription>
            </FieldContent>
            <Input
              id="replay-totp-code"
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              value={totpCode}
              aria-invalid={Boolean(error)}
              className="font-mono tracking-[0.35em]"
              placeholder="000000"
              onChange={(event) =>
                setTotpCode(event.target.value.replace(/\D/g, "").slice(0, 6))
              }
            />
            <FieldError>{error}</FieldError>
          </Field>
        </FieldGroup>

        <DialogFooter>
          <Button
            size="sm"
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={pending}
          >
            {t("common:cancel")}
          </Button>
          <Button
            size="sm"
            onClick={() => void handleReplay()}
            loading={pending}
            disabled={totpCode.length !== 6}
          >
            {pending ? t("deliveries.replaying") : t("deliveries.redeliver")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export function DeliveryDetailsDialog({
  delivery,
  appId,
  open,
  onOpenChange,
  onDeliveryReplayed,
}: DeliveryDetailsDialogProps): React.JSX.Element {
  const { t, i18n } = useTranslation(["workspace", "common"])
  const { orgSlug } = useParams({ strict: false })
  const [replayDialogOpen, setReplayDialogOpen] = React.useState(false)

  if (!delivery) return <></>

  // A missed push found by polling: no payload was received, so none can be
  // replayed.
  const catchUp = delivery.deliveryExternalId?.startsWith("catch-up:") ?? false
  const date = (value: string) =>
    new Date(value).toLocaleString(i18n.resolvedLanguage, {
      dateStyle: "medium",
      timeStyle: "medium",
    })
  const payload = delivery.payloadSample
  const elapsedMs = delivery.processedAt
    ? Date.parse(delivery.processedAt) - Date.parse(delivery.receivedAt)
    : null
  const facts: Array<[label: string, value: React.ReactNode]> = [
    [
      t("deliveries.reason"),
      delivery.decision === "enqueued"
        ? t("deliveries.reasonEnqueued")
        : delivery.decisionReason,
    ],
    [
      t("deliveries.source"),
      t(`deliveries.sources.${catchUp ? "catchUp" : delivery.source}`),
    ],
    [t("deliveries.receivedAt"), date(delivery.receivedAt)],
    [
      t("deliveries.processingTime"),
      elapsedMs === null
        ? null
        : elapsedMs < 1000
          ? t("deliveries.underOneSecond")
          : `${Math.round(elapsedMs / 1000)} s`,
    ],
    [
      t("deliveries.signatureValid"),
      catchUp
        ? null
        : t(delivery.signatureValid ? "deliveries.yes" : "deliveries.no"),
    ],
    [t("deliveries.retryCount"), delivery.retryCount || null],
    [
      t("deliveries.build"),
      delivery.buildId && orgSlug ? (
        <a
          href={appDeploymentPath(orgSlug, appId, delivery.buildId)}
          className="inline-flex items-center gap-1 text-primary hover:underline"
        >
          {t("deliveries.viewLogs")}
          <RiArrowRightUpLine className="size-4" aria-hidden="true" />
        </a>
      ) : null,
    ],
  ]

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[calc(100dvh-2rem)] flex-col sm:max-w-2xl">
        <DialogHeader className="pr-8">
          <DialogTitle className="flex flex-wrap items-center gap-2">
            {t("deliveries.details")}
            <DecisionBadge
              decision={delivery.decision}
              reason={delivery.decisionReason}
            />
          </DialogTitle>
          <DialogDescription className="font-mono text-xs break-all">
            {[
              delivery.event,
              delivery.ref?.replace(/^refs\/(heads|tags)\//, ""),
              delivery.commitSha?.slice(0, 7),
            ]
              .filter(Boolean)
              .join(" · ")}
          </DialogDescription>
        </DialogHeader>

        <Tabs
          key={delivery.id}
          defaultValue="payload"
          className="flex min-h-0 flex-1 flex-col gap-3"
        >
          <TabsList aria-label={t("deliveries.sections")}>
            <TabsTrigger value="payload" className="px-2.5">
              {t("deliveries.payload")}
            </TabsTrigger>
            <TabsTrigger value="details" className="px-2.5">
              {t("deliveries.overview")}
            </TabsTrigger>
          </TabsList>
          <TabsContent value="payload" className="flex min-h-0 flex-col">
            {payload == null ? (
              <p className="rounded-xl bg-panel p-4 text-sm text-muted-foreground">
                {t("deliveries.payloadMissing")}
              </p>
            ) : (
              <JsonCode value={payload} label={t("deliveries.payload")} />
            )}
          </TabsContent>
          <TabsContent
            value="details"
            className="scrollbar-thin min-h-0 overflow-y-auto"
          >
            <div className="space-y-2 rounded-2xl bg-panel p-2">
              <dl className="grid gap-2 sm:grid-cols-2">
                {facts.map(([label, value]) =>
                  value === null || value === undefined ? null : (
                    <div key={label} className={TILE}>
                      <dt className="text-xs text-muted-foreground">{label}</dt>
                      <dd className="mt-1 min-w-0 font-medium break-words text-foreground">
                        {value}
                      </dd>
                    </div>
                  )
                )}
              </dl>
              {delivery.commitMessage ? (
                <section className={TILE} aria-label={t("deliveries.commit")}>
                  <p className="mb-2 flex items-center justify-between gap-3 text-xs text-muted-foreground">
                    {t("deliveries.commit")}
                    <span className="font-mono">
                      {delivery.commitSha?.slice(0, 7)}
                    </span>
                  </p>
                  <CommitMessage message={delivery.commitMessage} />
                </section>
              ) : null}
            </div>
          </TabsContent>
        </Tabs>

        {catchUp ? null : (
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setReplayDialogOpen(true)}
              aria-label={t("deliveries.redeliverThis")}
            >
              <RiRestartLine aria-hidden="true" />
              {t("deliveries.redeliver")}
            </Button>
          </DialogFooter>
        )}
      </DialogContent>

      <ReplayTotpDialog
        open={replayDialogOpen}
        onOpenChange={setReplayDialogOpen}
        appId={appId}
        deliveryId={delivery.id}
        onReplayed={(newId) => onDeliveryReplayed?.(newId)}
      />
    </Dialog>
  )
}
