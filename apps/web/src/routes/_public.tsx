// SPDX-License-Identifier: AGPL-3.0-only
import { Outlet, createFileRoute } from "@tanstack/react-router"
import { createPageHead } from "../lib/page-metadata"
import { shouldSsrSession } from "../lib/api"
import {
  enforceInstanceState,
  redirectIfAuthenticated,
} from "../lib/auth-guards"

export const Route = createFileRoute("/_public")({
  ssr: shouldSsrSession,
  head: createPageHead("account"),
  beforeLoad: async ({ location, matches }) => {
    // Changing the presentation of a mounted login screen needs no API call.
    // Entry, reload, invalidation and other public routes still run both checks.
    const login = matches.find((match) => match.routeId === "/_public/login")
    if (login?.cause === "stay" && login.status === "success" && !login.invalid) {
      return
    }

    await enforceInstanceState(location.pathname)
    if (
      location.pathname !== "/setup" &&
      location.pathname !== "/invitations/accept"
    ) {
      await redirectIfAuthenticated()
    }
  },
  component: () => <Outlet />,
})
