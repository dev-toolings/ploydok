// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { Link, createFileRoute, useNavigate } from "@tanstack/react-router"
import { useTranslation } from "react-i18next"
import { Button } from "@workspace/ui/components/button"
import { Skeleton } from "@workspace/ui/components/skeleton"
import { Problem } from "../../components/cloudflare/Controls"
import { ShellPage, ShellPanel } from "../../components/layout/AppShell"
import {
  takeCloudflareReturn,
  useCompleteCloudflareAccess,
} from "../../lib/cloudflare"
import { createPageHead } from "../../lib/page-metadata"

const text = (value: unknown) =>
  typeof value === "string" || typeof value === "number"
    ? String(value)
    : undefined

/**
 * Cloudflare sends the browser back here. The code goes on through the API
 * client, which renews an expired session first: a long consent screen must
 * not lose the authorization.
 */
export const Route = createFileRoute("/_authed/cloudflare/callback")({
  head: createPageHead("cloudflare"),
  validateSearch: (
    search: Record<string, unknown>
  ): { state?: string; code?: string } => ({
    state: text(search.state),
    code: text(search.code),
  }),
  component: CloudflareCallbackPage,
})

function CloudflareCallbackPage() {
  const { t } = useTranslation("cloudflare")
  const { state, code } = Route.useSearch()
  const navigate = useNavigate()
  const { mutateAsync, error } = useCompleteCloudflareAccess()
  // The state works once: Strict Mode must not send it twice.
  const sent = React.useRef(false)

  React.useEffect(() => {
    if (!state || sent.current) return
    sent.current = true
    mutateAsync({ state, ...(code ? { code } : {}) })
      .then((result) => {
        const origin = takeCloudflareReturn()
        if (origin === "storage" && !result.error)
          return navigate({
            to: "/orgs/$orgSlug/storage",
            params: { orgSlug: result.orgSlug },
            search: { provider: "cloudflare-r2" },
            replace: true,
          })
        return navigate({
          to: "/orgs/$orgSlug/cloudflare",
          params: { orgSlug: result.orgSlug },
          search: {
            ...(origin && origin !== "storage" ? { tab: origin } : {}),
            ...(result.error ? { error: result.error } : {}),
          },
          replace: true,
        })
      })
      .catch(() => undefined)
  }, [state, code, mutateAsync, navigate])

  const failure = state ? error : "CF_OAUTH_STATE"
  return (
    <ShellPage title={t("callback.title")}>
      <ShellPanel title={t(failure ? "callback.failed" : "callback.working")}>
        {failure ? (
          <div className="space-y-4">
            <Problem error={failure} />
            <Button asChild variant="outline" size="sm">
              <Link to="/dashboard">{t("callback.back")}</Link>
            </Button>
          </div>
        ) : (
          <Skeleton aria-busy="true" className="h-16" />
        )}
      </ShellPanel>
    </ShellPage>
  )
}
