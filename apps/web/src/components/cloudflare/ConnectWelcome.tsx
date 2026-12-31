// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { useTranslation } from "react-i18next"
import { Button } from "@workspace/ui/components/button"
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
import { InstallationLink, TunnelDialog } from "./TunnelPanel"
import type { CloudflareConnection } from "@ploydok/shared"

type Open = "oauth" | "token" | "connector" | null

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
  const [serviceId, setServiceId] = React.useState<string>()
  const connector = React.useRef<HTMLButtonElement>(null)
  const authorize = React.useRef<HTMLButtonElement>(null)
  const token = React.useRef<HTMLButtonElement>(null)
  const close = () => setOpen(null)
  const tokenOnly = !client.configured && !client.canManage
  const tokenButton = (
    <Button
      ref={token}
      type="button"
      className="max-sm:min-h-11"
      variant={tokenOnly ? "default" : "outline"}
      onClick={() => setOpen("token")}
    >
      {t(tokenOnly ? "token.title" : "token.add")}
    </Button>
  )
  return (
    <div className="mx-auto w-full max-w-[700px] space-y-6">
      {client.configured ? (
        <Section title={t("pending.title")} hint={t("pending.hint")}>
          <div className="space-y-4">
            <Row
              label={t("pending.workspace.title")}
              hint={t("pending.workspace.hint")}
            >
              <Button
                ref={authorize}
                type="button"
                className="max-sm:min-h-11"
                onClick={() => setOpen("oauth")}
              >
                {t("oauth.title")}
              </Button>
            </Row>
            {client.canManage && (
              <div className="rounded-xl bg-panel-inset p-3">
                <Row
                  label={t("client.instanceTitle")}
                  hint={t("client.shared")}
                >
                  <OAuthClientDialog>
                    <Button
                      type="button"
                      variant="ghost"
                      className="max-sm:min-h-11"
                    >
                      {t("client.manage")}
                    </Button>
                  </OAuthClientDialog>
                </Row>
              </div>
            )}
          </div>
        </Section>
      ) : (
        <Section title={t("welcome.title")} hint={t("welcome.hint")}>
          <div className="space-y-4 rounded-xl bg-panel-inset p-3">
            {(["dns", "cdn", "tunnels"] as const).map((feature) => (
              <Row
                key={feature}
                label={t(`feature.${feature}.title`)}
                hint={t(`feature.${feature}.hint`)}
              />
            ))}
          </div>
          <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
            <p className="min-w-0 flex-1 basis-64 text-[13px] leading-5 text-pretty text-muted-foreground">
              {t(tokenOnly ? "welcome.next.wait" : "welcome.next.prepare")}
            </p>
            {tokenOnly ? (
              tokenButton
            ) : (
              <OAuthClientDialog onPrepared={() => setOpen("oauth")}>
                <Button type="button" className="max-sm:min-h-11">
                  {t("welcome.prepare")}
                </Button>
              </OAuthClientDialog>
            )}
          </div>
        </Section>
      )}
      <Section title={t("onboarding.alternatives")}>
        <div className="space-y-4">
          {!tokenOnly && (
            <Row label={t("token.title")} hint={t("token.hint")}>
              {tokenButton}
            </Row>
          )}
          <Row label={t("welcome.tunnel")} hint={t("welcome.tunnelHint")}>
            <Button
              ref={connector}
              type="button"
              className="max-sm:min-h-11"
              variant="outline"
              onClick={() => setOpen("connector")}
            >
              {t("welcome.connector")}
            </Button>
          </Row>
          {serviceId && <InstallationLink org={org} serviceId={serviceId} />}
        </div>
      </Section>
      {open && open !== "connector" && (
        <Dialog
          open
          onOpenChange={(value) => {
            if (!value) close()
          }}
        >
          <DialogContent
            className="max-h-[94dvh] grid-cols-1 grid-rows-[auto_minmax(0,1fr)] sm:max-w-lg max-sm:[&>[data-slot=dialog-close]]:size-11"
            onCloseAutoFocus={(event) => {
              event.preventDefault()
              const trigger = open === "token" ? token : authorize
              trigger.current?.focus()
            }}
          >
            <DialogHeader className="pr-10">
              <DialogTitle className="leading-6">
                {t(open === "token" ? "token.title" : "oauth.title")}
              </DialogTitle>
            </DialogHeader>
            <div className="space-y-4 overflow-y-auto overscroll-contain p-1">
              <DialogDescription>
                {t(open === "token" ? "token.hint" : "oauth.hint")}
              </DialogDescription>
              {open === "token" ? (
                <ApiTokenForm org={org} replace={false} onSaved={close} />
              ) : (
                <AccessForm
                  org={org}
                  initial={["dns", "cdn", "tunnels"]}
                  submit={t("oauth.continue")}
                />
              )}
            </div>
          </DialogContent>
        </Dialog>
      )}
      {open === "connector" && (
        <TunnelDialog
          action={{ kind: "manual" }}
          org={org}
          accountId=""
          zones={[]}
          apps={[]}
          returnFocus={connector}
          onInstalled={setServiceId}
          close={close}
        />
      )}
    </div>
  )
}
