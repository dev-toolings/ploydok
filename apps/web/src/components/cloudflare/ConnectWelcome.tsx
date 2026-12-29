// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { Link } from "@tanstack/react-router"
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
import { Row, Section } from "./Section"
import { TunnelDialog } from "./TunnelPanel"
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
  const close = () => setOpen(null)
  const next = client.configured
    ? "connect"
    : client.canManage
      ? "prepare"
      : "wait"
  return (
    <div className="mx-auto w-full max-w-[700px] space-y-6">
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
            {next === "connect" && (
              <Button type="button" onClick={() => setOpen("oauth")}>
                {t("connect")}
              </Button>
            )}
            {next === "prepare" && (
              <Button asChild>
                <Link to="/settings/cloudflare" search={{ org }}>
                  {t("welcome.prepare")}
                </Link>
              </Button>
            )}
          </div>
        </div>
      </Section>
      <div className="rounded-2xl bg-panel p-4">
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
