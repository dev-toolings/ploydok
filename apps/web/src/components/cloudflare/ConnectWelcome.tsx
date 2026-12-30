// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { useTranslation } from "react-i18next"
import { Badge } from "@workspace/ui/components/badge"
import { Button } from "@workspace/ui/components/button"
import { DataTable } from "@workspace/ui/components/data-table"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "../i18n/dialog"
import { AccessForm } from "./AccessForm"
import { ApiTokenForm } from "./ApiTokenForm"
import { OAuthClientDialog } from "./OAuthClientDialog"
import { Row, Section } from "./Section"
import { TunnelDialog } from "./TunnelPanel"
import type { ColumnDef } from "@workspace/ui/components/data-table"
import type { CloudflareConnection } from "@ploydok/shared"

type Open = "oauth" | "token" | "connector" | null

type Step = "client" | "workspace"
const STEPS: Array<Step> = ["client", "workspace"]

/** The OAuth application is saved, this workspace is not authorized yet. */
function PendingConnection({
  canManage,
  onContinue,
}: {
  canManage: boolean
  onContinue: () => void
}) {
  const { t } = useTranslation("cloudflare")
  const columns: Array<ColumnDef<Step>> = [
    {
      id: "step",
      header: t("pending.step"),
      cell: ({ row: { original: step } }) => (
        <div className="space-y-0.5">
          <p>{t(`pending.${step}.title`)}</p>
          <p className="text-[13px] leading-5 font-normal text-muted-foreground">
            {t(`pending.${step}.hint`)}
          </p>
        </div>
      ),
    },
    {
      id: "status",
      header: t("pending.status"),
      cell: ({ row: { original: step } }) => (
        <Badge variant={step === "client" ? "success" : "warning"}>
          {t(`pending.${step}.status`)}
        </Badge>
      ),
    },
    {
      id: "action",
      header: () => <span className="sr-only">{t("pending.action")}</span>,
      cell: ({ row: { original: step } }) => (
        <div className="flex justify-end">
          {step === "workspace" ? (
            <Button type="button" size="sm" onClick={onContinue}>
              {t("oauth.title")}
            </Button>
          ) : (
            canManage && (
              <OAuthClientDialog>
                <Button type="button" size="sm" variant="outline">
                  {t("client.manage")}
                </Button>
              </OAuthClientDialog>
            )
          )}
        </div>
      ),
    },
  ]
  return (
    <Section title={t("pending.title")} hint={t("pending.hint")}>
      {/* Narrow enough for a phone: the last step must stay on screen. */}
      <DataTable
        columns={columns}
        rows={STEPS}
        paginate={false}
        className="[&_table]:min-w-0 max-sm:[&_td]:px-2 max-sm:[&_th]:px-2"
      />
    </Section>
  )
}

/** Before any connection: what Cloudflare brings, and one main action. */
export function ConnectWelcome({
  org,
  client,
}: {
  org: string
  client: CloudflareConnection["client"]
}) {
  const { t } = useTranslation("cloudflare")
  const [open, setOpen] = React.useState<Open>(null)
  const close = () => setOpen(null)
  const next = client.canManage ? "prepare" : "wait"
  return (
    <div className="mx-auto w-full max-w-[700px] space-y-6">
      {client.configured ? (
        <PendingConnection
          canManage={client.canManage}
          onContinue={() => setOpen("oauth")}
        />
      ) : (
        <Section title={t("welcome.title")} hint={t("welcome.hint")}>
          <div className="space-y-4">
            {(["dns", "cdn", "tunnels"] as const).map((feature) => (
              <Row
                key={feature}
                label={t(`feature.${feature}.title`)}
                hint={t(`feature.${feature}.hint`)}
              />
            ))}
          </div>
          <div className="mt-5 flex flex-wrap items-center justify-between gap-4 border-t border-border pt-4">
            <p className="min-w-0 flex-1 basis-64 text-[13px] leading-5 text-pretty text-muted-foreground">
              {t("welcome.next." + next)}
            </p>
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                variant="outline"
                onClick={() => setOpen("token")}
              >
                {t("token.title")}
              </Button>
              {next === "prepare" && (
                <OAuthClientDialog onPrepared={() => setOpen("oauth")}>
                  <Button type="button">{t("welcome.prepare")}</Button>
                </OAuthClientDialog>
              )}
            </div>
          </div>
        </Section>
      )}
      <div className="space-y-4 rounded-2xl bg-panel p-4">
        {client.configured && (
          <Row label={t("token.title")} hint={t("token.hint")}>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => setOpen("token")}
            >
              {t("token.add")}
            </Button>
          </Row>
        )}
        <Row label={t("welcome.tunnel")} hint={t("welcome.tunnelHint")}>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => setOpen("connector")}
          >
            {t("welcome.connector")}
          </Button>
        </Row>
      </div>
      <Dialog
        open={open === "oauth" || open === "token"}
        onOpenChange={(value) => {
          if (!value) close()
        }}
      >
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>
              {t(open === "token" ? "token.title" : "oauth.title")}
            </DialogTitle>
            <DialogDescription>
              {t(open === "token" ? "token.hint" : "oauth.hint")}
            </DialogDescription>
          </DialogHeader>
          {open === "token" ? (
            <ApiTokenForm org={org} replace={false} />
          ) : (
            <AccessForm
              org={org}
              initial={["dns", "cdn", "tunnels"]}
              submit={t("oauth.continue")}
            />
          )}
        </DialogContent>
      </Dialog>
      {open === "connector" && (
        <TunnelDialog
          action={{ kind: "manual" }}
          org={org}
          accountId=""
          zones={[]}
          apps={[]}
          close={close}
        />
      )}
    </div>
  )
}
