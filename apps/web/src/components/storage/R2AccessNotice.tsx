// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { RiArrowRightUpLine } from "@remixicon/react"
import { Link } from "@tanstack/react-router"
import { useTranslation } from "react-i18next"
import { Button } from "@workspace/ui/components/button"
import { requestCloudflareAccess } from "../../lib/cloudflare"
import { usePendingAction } from "../../lib/hooks/use-pending-action"
import { Problem } from "../cloudflare/Controls"
import { DialogFooter } from "../i18n/dialog"
import type { CloudflareConnection } from "@ploydok/shared"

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
    <div className="space-y-4">
      <div className="space-y-1.5">
        <p className="text-sm font-medium text-foreground">
          {t("r2Connected.noticeTitle")}
        </p>
        <p className="text-sm text-pretty text-muted-foreground">
          {t(canAsk ? "r2Connected.missing" : "r2Connected.connect")}
        </p>
      </div>
      <Problem error={error} />
      {canAsk && error != null ? (
        <p className="text-xs text-pretty text-muted-foreground">
          {t("r2Connected.grantHint")}
        </p>
      ) : null}
      <DialogFooter>
        <Button
          asChild
          variant={canAsk ? "outline" : "default"}
          className="max-sm:min-h-11"
        >
          <Link
            to="/orgs/$orgSlug/cloudflare"
            params={{ orgSlug: org }}
            search={connection.connected ? { manage: true } : {}}
          >
            {t(
              canAsk ? "r2Connected.missingAction" : "r2Connected.connectAction"
            )}
          </Link>
        </Button>
        {canAsk ? (
          <Button
            type="button"
            className="max-sm:min-h-11"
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
      </DialogFooter>
    </div>
  )
}
