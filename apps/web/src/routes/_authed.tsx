// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { Outlet, createFileRoute, useRouter } from "@tanstack/react-router"
import { createPageHead } from "../lib/page-metadata"
import { AppShell } from "../components/layout/AppShell"
import { EventsProvider } from "../lib/events-provider"
import { useDeploymentToasts } from "../lib/deployment-toasts"
import { readCollapsedNavGroups } from "../lib/sidebar-groups"
import {
  TimeZoneProvider,
  readTimeZone,
  rememberTimeZone,
} from "../lib/time-zone"
import { requireOnboardedSession } from "../lib/auth-guards"
import type { Me } from "@ploydok/shared"

function AuthedLayout(): React.JSX.Element {
  useDeploymentToasts()
  const { collapsedNavGroups, timeZone } = Route.useRouteContext()
  const router = useRouter()
  React.useEffect(() => {
    // First visit: the server rendered in UTC. Load the context again so the
    // dates switch to the user's zone once, then the cookie keeps them right.
    if (rememberTimeZone(timeZone)) void router.invalidate()
  }, [router, timeZone])
  return (
    <TimeZoneProvider value={timeZone}>
      <AppShell initialCollapsedNavGroups={collapsedNavGroups}>
        <Outlet />
      </AppShell>
    </TimeZoneProvider>
  )
}

// Legacy path redirects (/dashboard, /apps/**, /databases/**) are handled by
// dedicated splat/stub routes — see _authed/dashboard.tsx, _authed/apps.$.tsx
// and _authed/databases.$.tsx. This layout just runs the shared auth guard.
export const Route = createFileRoute("/_authed")({
  head: createPageHead("dashboard"),
  beforeLoad: async (): Promise<{
    me: Me
    collapsedNavGroups: Array<string>
    timeZone: string
  }> => {
    return {
      me: await requireOnboardedSession(),
      collapsedNavGroups: await readCollapsedNavGroups(),
      timeZone: await readTimeZone(),
    }
  },
  component: () => (
    <EventsProvider>
      <AuthedLayout />
    </EventsProvider>
  ),
})
