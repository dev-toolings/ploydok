// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { createFileRoute, useParams } from "@tanstack/react-router"
import { useTranslation } from "react-i18next"
import { Badge } from "@workspace/ui/components/badge"
import { Button } from "@workspace/ui/components/button"
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@workspace/ui/components/card"
import { Skeleton } from "@workspace/ui/components/skeleton"
import {
  RiBookOpenLine,
  RiExternalLinkLine,
  RiGlobalLine,
} from "@remixicon/react"
import { createPageHead } from "../../../../../../lib/page-metadata"
import {
  useCreateDomain,
  useDeleteDomain,
  useDirectAccess,
  useDomainAccess,
  useDomains,
  usePublishTunnel,
  useRetryVerification,
  useSwitchTlsMode,
} from "../../../../../../lib/domains"
import {
  AccessBadge,
  DomainCard,
} from "../../../../../../components/domains/DomainCard"
import { AddDomainDialog } from "../../../../../../components/domains/AddDomainDialog"
import { TunnelHostRow } from "../../../../../../components/domains/TunnelHostRow"
import { TlsModeSwitcher } from "../../../../../../components/domains/TlsModeSwitcher"
import { CdnSection } from "../../../../../../components/apps/CdnSection"
import { ProtectionSection } from "../../../../../../components/apps/ProtectionSection"
import { useApp } from "../../../../../../lib/apps"
import { useCloudflareConnection } from "../../../../../../lib/cloudflare"
import { useMe } from "../../../../../../lib/auth"
import type { Domain } from "../../../../../../lib/domains"

const DOCS_BASE_URL = import.meta.env.VITE_DOCS_URL ?? "http://localhost:4321"

function AppDomainsTab(): React.JSX.Element {
  const { t } = useTranslation(["apps", "common"])
  const { id: routeAppId, orgSlug } = useParams({ strict: false })
  const appId = routeAppId!
  const org = orgSlug!

  const { data: app } = useApp(appId, { subscribeToEvents: false })
  const {
    data: domains,
    isLoading,
    isError,
    isFetching,
    refetch,
  } = useDomains(appId)
  const { mutateAsync: createDomain, isPending: isAdding } =
    useCreateDomain(appId)
  const deletion = useDeleteDomain(appId)
  const { mutateAsync: switchTlsMode, isPending: isSwitching } =
    useSwitchTlsMode(appId)
  const verification = useRetryVerification(appId)
  const { data: me } = useMe()
  const { data: accessRows, isLoading: accessLoading } = useDomainAccess(appId)
  const { data: directAccess = true } = useDirectAccess(appId)
  // Readable by owners only, like everything that changes Cloudflare.
  const canTunnel = !!useCloudflareConnection(org).data?.connected
  const tunnel = usePublishTunnel(org, appId)
  const access = new Map(
    accessRows?.map((row) => [row.hostname, row] as const)
  )
  // Hostnames without a direct custom domain: tunnels and managed CDN.
  const cloudflareRows = (accessRows ?? []).filter(
    ({ hostname }) =>
      hostname !== app?.domain &&
      domains?.every((domain) => domain.hostname !== hostname)
  )

  const lockReason = me?.needs_second_factor ? t("domains.need2fa") : undefined

  const [switchTarget, setSwitchTarget] = React.useState<Domain | null>(null)

  return (
    <div className="w-full space-y-4 px-4 py-6 md:px-8 md:py-8">
      <Card>
        <CardHeader className="max-sm:has-data-[slot=card-action]:grid-cols-1">
          <CardTitle>
            <h2>{t("nav.domains")}</h2>
          </CardTitle>
          <CardDescription>{t("domains.customHint")}</CardDescription>
          <CardAction className="flex items-center gap-2 max-sm:col-start-1 max-sm:row-span-1 max-sm:row-start-3 max-sm:mt-2 max-sm:justify-self-start">
            <Button
              asChild
              size="sm"
              variant="outline"
              title={t("domains.docsTitle")}
            >
              <a
                href={`${DOCS_BASE_URL}/docs/domains-tls`}
                target="_blank"
                rel="noopener noreferrer"
              >
                <RiBookOpenLine className="size-4" aria-hidden="true" />
                {t("domains.docs")}
              </a>
            </Button>
            <AddDomainDialog
              org={org}
              appId={appId}
              directAccess={directAccess}
              onAdd={(params) => createDomain(params)}
              isAdding={isAdding}
              lockReason={lockReason}
            />
          </CardAction>
        </CardHeader>

        <CardContent>
          <div className="divide-y divide-border overflow-hidden rounded-lg bg-panel-inset shadow-[0_1px_1px_0_#0000000d] dark:shadow-[0_1px_1px_0_#00000024]">
            {app?.domain && (
              <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3">
                <a
                  className="inline-flex min-w-0 items-center gap-1.5 text-sm font-medium hover:underline"
                  href={app.publicUrl ?? `http://${app.domain}`}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <span className="min-w-0 break-all">{app.domain}</span>
                  <RiExternalLinkLine
                    className="size-3.5 shrink-0 text-muted-foreground"
                    aria-hidden="true"
                  />
                </a>
                <span className="inline-flex gap-1.5">
                  {accessLoading ? (
                    <Skeleton className="h-5 w-16" />
                  ) : (
                    <AccessBadge access={access.get(app.domain)?.access} />
                  )}
                  <Badge variant="secondary">
                    {t("domains.defaultDomain")}
                  </Badge>
                </span>
              </div>
            )}

            {cloudflareRows.map((row) => (
              <TunnelHostRow
                key={row.hostname}
                appId={appId}
                org={org}
                row={row}
                canManage={canTunnel}
                directAccess={directAccess}
                lockReason={lockReason}
              />
            ))}

            {isError ? (
              <div
                role="alert"
                className="flex flex-wrap items-center justify-between gap-3 px-4 py-4"
              >
                <div>
                  <p className="text-sm font-medium text-destructive">
                    {t("domains.loadFailed")}
                  </p>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {t("domains.loadFailedHint")}
                  </p>
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  loading={isFetching}
                  onClick={() => void refetch()}
                >
                  {t("common:retry")}
                </Button>
              </div>
            ) : isLoading || accessLoading ? (
              <div
                aria-busy="true"
                className="flex items-center justify-between gap-4 px-4 py-4"
              >
                <Skeleton className="h-4 w-48" />
                <Skeleton className="h-5 w-16" />
              </div>
            ) : domains && domains.length > 0 ? (
              domains.map((domain) => (
                <DomainCard
                  key={domain.id}
                  domain={domain}
                  access={access.get(domain.hostname)?.access}
                  cdn={access.get(domain.hostname)?.cdn}
                  onDelete={(id) =>
                    deletion.mutate({
                      domainId: id,
                      removeCdn: access.get(domain.hostname)?.cdn,
                    })
                  }
                  onRetry={(id) => verification.mutate({ domainId: id })}
                  onSwitchMode={() => setSwitchTarget(domain)}
                  onUseTunnel={
                    canTunnel && !domain.hostname.startsWith("*.")
                      ? (hostname) =>
                          tunnel.mutate({
                            hostname,
                            removeCdn: access.get(hostname)?.cdn,
                          })
                      : undefined
                  }
                  isMoving={
                    tunnel.isPending &&
                    tunnel.variables.hostname === domain.hostname
                  }
                  isDeleting={
                    deletion.isPending &&
                    deletion.variables.domainId === domain.id
                  }
                  isRetrying={
                    verification.isPending &&
                    verification.variables.domainId === domain.id
                  }
                  lockReason={lockReason}
                />
              ))
            ) : cloudflareRows.length > 0 ? null : (
              <div className="flex flex-col items-center px-4 py-10 text-center">
                <RiGlobalLine
                  className="size-6 text-muted-foreground"
                  aria-hidden="true"
                />
                <p className="mt-3 text-sm font-medium">
                  {t("domains.emptyCustomTitle")}
                </p>
                <p className="mt-1 max-w-[60ch] text-xs leading-5 text-balance text-muted-foreground">
                  {t("domains.verifyHint")}
                </p>
              </div>
            )}
          </div>
        </CardContent>
      </Card>

      {switchTarget && (
        <TlsModeSwitcher
          domainId={switchTarget.id}
          wildcard={switchTarget.hostname.startsWith("*.")}
          currentMode={switchTarget.tlsMode}
          open={Boolean(switchTarget)}
          onOpenChange={(open) => {
            if (!open) setSwitchTarget(null)
          }}
          onSwitch={(params) => switchTlsMode(params)}
          isSwitching={isSwitching}
        />
      )}

      <div className="grid items-start gap-4 xl:grid-cols-2">
        <CdnSection appId={appId} />
        <ProtectionSection appId={appId} />
      </div>
    </div>
  )
}

export const Route = createFileRoute("/_authed/orgs/$orgSlug/apps/$id/domains")(
  {
    head: createPageHead("domains"),
    component: AppDomainsTab,
  }
)
