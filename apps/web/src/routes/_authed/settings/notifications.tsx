// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { createFileRoute } from "@tanstack/react-router"
import { useTranslation } from "react-i18next"
import { createPageHead } from "../../../lib/page-metadata"
import { ShellPage } from "../../../components/layout/AppShell"
import { ChannelList } from "../../../components/notifications/ChannelList"

export const Route = createFileRoute("/_authed/settings/notifications")({
  head: createPageHead("notifications"),
  component: NotificationsPage,
})

function NotificationsPage(): React.JSX.Element {
  const { t } = useTranslation("settings")
  return (
    <ShellPage
      title={t("notifications.pageTitle")}
      description={t("notifications.pageDescription")}
    >
      <ChannelList showHeader={false} />
    </ShellPage>
  )
}
