// SPDX-License-Identifier: AGPL-3.0-only
import { useTranslation } from "react-i18next"
import {
  RiDeleteBinLine,
  RiExternalLinkLine,
  RiLoopRightLine,
  RiServerLine,
} from "@remixicon/react"
import { Badge } from "@workspace/ui/components/badge"
import { Button } from "@workspace/ui/components/button"
import {
  useCreateDomain,
  usePublishTunnel,
  useUnpublishTunnel,
} from "../../lib/domains"
import { ConfirmIconButton } from "./ConfirmIconButton"
import { AccessBadge } from "./DomainCard"
import type * as React from "react"
import type { DomainAccessRow } from "../../lib/domains"

/** A hostname that Cloudflare serves for this app: tunnel or managed CDN. */
export function TunnelHostRow({
  appId,
  org,
  row,
  canManage,
  directAccess,
  lockReason,
}: {
  appId: string
  org: string
  row: DomainAccessRow
  canManage: boolean
  directAccess: boolean
  lockReason?: string
}): React.JSX.Element {
  const { t } = useTranslation("apps")
  const publish = usePublishTunnel(org, appId)
  const unpublish = useUnpublishTunnel(org, appId)
  const direct = useCreateDomain(appId)
  const { hostname, tunnel, cdn } = row
  const locked = { hostname, lockReason, cdn }
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3">
      <a
        className="inline-flex min-w-0 items-center gap-1.5 text-sm font-medium hover:underline"
        href={`https://${hostname}`}
        target="_blank"
        rel="noopener noreferrer"
      >
        <span className="min-w-0 break-all">{hostname}</span>
        <RiExternalLinkLine
          className="size-3.5 shrink-0 text-muted-foreground"
          aria-hidden="true"
        />
      </a>
      <div className="flex shrink-0 items-center gap-1">
        <span className="mr-2 inline-flex gap-1.5">
          <AccessBadge access={tunnel ? "tunnel" : row.access} />
          {tunnel === "failed" && (
            <Badge variant="destructive">{t("domains.failed")}</Badge>
          )}
          {tunnel === "pending" && (
            <Badge variant="warning">{t("domains.pending")}</Badge>
          )}
        </span>
        {tunnel && canManage && (
          <>
            {tunnel !== "configured" && (
              <Button
                size="icon-sm"
                variant="ghost"
                loading={publish.isPending}
                disabled={Boolean(lockReason)}
                onClick={() => publish.mutate({ hostname })}
                title={lockReason ?? t("domains.tunnel.retry")}
                aria-label={`${t("domains.tunnel.retry")}: ${hostname}`}
              >
                <RiLoopRightLine className="size-4" aria-hidden="true" />
              </Button>
            )}
            {directAccess && (
              <ConfirmIconButton
                {...locked}
                label={t("domains.tunnel.toDirect")}
                icon={<RiServerLine className="size-4" aria-hidden="true" />}
                title={t("domains.tunnel.toDirectTitle")}
                description={t("domains.tunnel.switchHint", { hostname })}
                action={t("domains.tunnel.switch")}
                loading={direct.isPending}
                onConfirm={() =>
                  direct.mutate({ hostname, tls_mode: "auto", remove_cdn: cdn })
                }
              />
            )}
            <ConfirmIconButton
              {...locked}
              destructive
              label={t("domains.removeDomain")}
              icon={<RiDeleteBinLine className="size-4" aria-hidden="true" />}
              title={t("domains.tunnel.removeTitle")}
              description={t("domains.tunnel.removeHint", { hostname })}
              action={t("domains.remove")}
              loading={unpublish.isPending}
              onConfirm={() => unpublish.mutate({ hostname, removeCdn: cdn })}
            />
          </>
        )}
      </div>
    </div>
  )
}
