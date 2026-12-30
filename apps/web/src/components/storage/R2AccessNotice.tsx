// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { RiArrowRightUpLine } from "@remixicon/react"
import { Link } from "@tanstack/react-router"
import { useTranslation } from "react-i18next"
import { Button } from "@workspace/ui/components/button"
import { requestCloudflareAccess } from "../../lib/cloudflare"
import { usePendingAction } from "../../lib/hooks/use-pending-action"
import { Problem } from "../cloudflare/Controls"
import type { CloudflareConnection } from "@ploydok/shared"

/** Leads to the access that makes the keys below unnecessary. */
export function R2AccessNotice({
  org,
  connection,
}: {
  org: string
  connection: CloudflareConnection
}): React.JSX.Element {
  const { t } = useTranslation("storage")
  const [error, setError] = React.useState<unknown>(null)
  const { oauth, client } = connection
  // Stays pending until the browser leaves for Cloudflare.
  const { pending, run } = usePendingAction(
    async () => {
      const features = new Set(oauth?.features ?? []).add("r2")
      window.location.assign(
        await requestCloudflareAccess(org, [...features], "storage")
      )
    },
    { keepPendingOnSuccess: true, onError: setError }
  )
  const canAsk = !!oauth && client.configured
  return (
    <div className="space-y-3 rounded-lg bg-panel p-4">
      <div className="space-y-1">
        <p className="text-sm font-medium text-foreground">
          {t("r2Connected.noticeTitle")}
        </p>
        <p className="text-sm text-pretty text-muted-foreground">
          {t(canAsk ? "r2Connected.missing" : "r2Connected.connect")}
        </p>
      </div>
      <Problem error={error} />
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        {canAsk ? (
          <Button
            type="button"
            size="sm"
            loading={pending}
            onClick={() => {
              setError(null)
              run().catch(() => undefined)
            }}
          >
            {t("r2Connected.grant")}
            <RiArrowRightUpLine aria-hidden="true" />
          </Button>
        ) : null}
        <Link
          to="/orgs/$orgSlug/cloudflare"
          params={{ orgSlug: org }}
          search={connection.connected ? { manage: true } : {}}
          className="text-sm font-medium text-primary hover:underline"
        >
          {t(canAsk ? "r2Connected.missingAction" : "r2Connected.connectAction")}
        </Link>
      </div>
      {canAsk ? (
        <p className="text-xs text-pretty text-muted-foreground">
          {t("r2Connected.grantHint")}
        </p>
      ) : null}
    </div>
  )
}
