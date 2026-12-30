// SPDX-License-Identifier: AGPL-3.0-only
import { useTranslation } from "react-i18next"
import { Badge } from "@workspace/ui/components/badge"
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@workspace/ui/components/card"
import { WebhookDeliveriesTable } from "../webhooks/WebhookDeliveriesTable"
import { useApp } from "../../lib/apps"
import { GitHubWebhookCard } from "./GitHubSource"
import type * as React from "react"

export function WebhooksPanel({ appId }: { appId: string }): React.JSX.Element {
  const { t } = useTranslation("apps")
  const { data: app } = useApp(appId)
  return (
    <div
      className={
        app?.gitProvider === "github"
          ? "grid items-start gap-4 xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]"
          : undefined
      }
    >
      <Card>
        <CardHeader>
          <CardTitle>{t("webhooks.incoming")}</CardTitle>
          <CardDescription>{t("webhooks.incomingDesc")}</CardDescription>
          <CardAction>
            <div className="flex flex-wrap items-center gap-2">
              {app?.gitProvider ? (
                <Badge variant="secondary">{app.gitProvider}</Badge>
              ) : null}
            </div>
          </CardAction>
        </CardHeader>

        <CardContent>
          <WebhookDeliveriesTable appId={appId} />
        </CardContent>
      </Card>
      {app?.gitProvider === "github" ? (
        <GitHubWebhookCard appId={appId} />
      ) : null}
    </div>
  )
}
