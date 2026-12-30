// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { useTranslation } from "react-i18next"
import {
  RiCloseLine,
  RiCloudLine,
  RiDeleteBin6Line,
  RiExternalLinkLine,
  RiQuestionLine,
} from "@remixicon/react"
import { Alert, AlertDescription } from "@workspace/ui/components/alert"
import { Button } from "@workspace/ui/components/button"
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@workspace/ui/components/card"
import { Input } from "@workspace/ui/components/input"
import { Label } from "@workspace/ui/components/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@workspace/ui/components/select"
import { Skeleton } from "@workspace/ui/components/skeleton"
import { Switch } from "@workspace/ui/components/switch"
import { Textarea } from "@workspace/ui/components/textarea"
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@workspace/ui/components/tooltip"
import { Link } from "@tanstack/react-router"
import {
  cloudflareMinimumTtl,
  cloudflareZoneForHostname,
} from "@ploydok/shared"
import i18n from "../../lib/i18n"
import { useDomainAccess } from "../../lib/domains"
import { useCurrentOrganizationSlug } from "../../lib/organizations"
import {
  cloudflareMessage,
  useCloudflareConnection,
  useZones,
} from "../../lib/cloudflare"
import { Choice, Confirmation, Problem } from "../cloudflare/Controls"
import { PurgeDialog } from "../cloudflare/PurgeDialog"
import {
  useAppCdn,
  useAppCloudflareCdn,
  usePreviewCloudflareCdn,
  useUpdateAppCdn,
  useUpdateAppCloudflareCdn,
} from "../../lib/apps"
import { CaddyConfigDialog } from "./CaddyConfigDialog"
import type { CdnConfig, CdnMode, CloudflareManagedCdn } from "@ploydok/shared"

const DEFAULT_CDN_CONFIG: CdnConfig = {
  mode: "off",
  cache_ttl_s: 300,
  cache_paths: [],
  compression: false,
  image_optim: false,
  headers: {},
  external_provider: null,
}

const CLOUDFLARE_GUIDE_IMAGES = {
  customize: "/guides/cloudflare/api-token-customize.webp",
  summary: "/guides/cloudflare/api-token-summary.webp",
  complete: "/guides/cloudflare/api-token-complete.webp",
} as const

type GuideImagePreview = {
  src: string
  alt: string
  caption: string
}

function pathsToText(paths: Array<string>): string {
  return paths.join("\n")
}

function parsePaths(value: string): Array<string> {
  return value
    .split(/[\n,]/)
    .map((item) => item.trim())
    .filter(Boolean)
}

function headersToText(headers: Record<string, string>): string {
  return Object.keys(headers).length > 0 ? JSON.stringify(headers, null, 2) : ""
}

function parseHeaders(value: string): Record<string, string> {
  if (!value.trim()) return {}
  const parsed = JSON.parse(value) as unknown
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(i18n.t("apps:cdn.headersMustBeObject"))
  }

  const headers: Record<string, string> = {}
  for (const [key, headerValue] of Object.entries(parsed)) {
    if (typeof headerValue !== "string") {
      throw new Error(i18n.t("apps:cdn.headerMustBeString", { key }))
    }
    headers[key] = headerValue
  }
  return headers
}

export function CdnSection({ appId }: { appId: string }): React.JSX.Element {
  const { t } = useTranslation(["apps", "common"])
  const { data, isLoading, error, refetch: refetchCdn } = useAppCdn(appId)
  const {
    data: cloudflare,
    isLoading: cloudflareLoading,
    refetch: refetchCloudflare,
  } = useAppCloudflareCdn(appId)
  const update = useUpdateAppCdn()
  const updateCloudflare = useUpdateAppCloudflareCdn()
  const config = data ?? DEFAULT_CDN_CONFIG
  const [mode, setMode] = React.useState<CdnMode>(config.mode)
  const [ttl, setTtl] = React.useState(String(config.cache_ttl_s))
  const [pathsText, setPathsText] = React.useState(
    pathsToText(config.cache_paths)
  )
  const [compression, setCompression] = React.useState(config.compression)
  const [imageOptim, setImageOptim] = React.useState(config.image_optim)
  const [headersText, setHeadersText] = React.useState(
    headersToText(config.headers)
  )
  const orgSlug = useCurrentOrganizationSlug() ?? ""
  const access = useDomainAccess(appId)
  const connection = useCloudflareConnection(orgSlug)
  // A .localhost test address can never belong to a Cloudflare zone.
  const hasPublicHostname = !!access.data?.some(
    (row) => !row.hostname.endsWith(".localhost")
  )
  const zones = useZones(
    orgSlug,
    (mode === "external" || hasPublicHostname) && !!connection.data?.connected
  )
  const preview = usePreviewCloudflareCdn(appId)
  const [review, setReview] = React.useState<CloudflareManagedCdn | null>(null)
  const [disable, setDisable] = React.useState<CdnConfig | null>(null)
  const [purge, setPurge] = React.useState(false)
  const [cloudflareZoneId, setCloudflareZoneId] = React.useState("")
  const [cloudflareHostname, setCloudflareHostname] = React.useState("")
  const [cloudflareOrigin, setCloudflareOrigin] = React.useState("")
  const [formError, setFormError] = React.useState<string | null>(null)
  const [guideOpen, setGuideOpen] = React.useState(false)
  const zone =
    zones.data?.find((z) => z.id === cloudflareZoneId) ??
    cloudflareZoneForHostname(zones.data ?? [], cloudflareHostname) ??
    (zones.data?.length === 1 ? zones.data[0] : undefined)
  // Only a hostname this app answers can be cached. A tunnel sets its origin.
  // Until both lists arrive, the saved settings stand in: the fields must not
  // show one value and then another on every page load.
  const loaded = access.data && zones.data
  const saved = cloudflare?.hostname
    ? [
        {
          hostname: cloudflare.hostname,
          tunnel: !!cloudflare.origin?.endsWith(".cfargotunnel.com"),
        },
      ]
    : []
  const inZone = loaded
    ? access.data.filter((row) =>
        cloudflareZoneForHostname(zones.data, row.hostname)
      )
    : []
  const hostnames = loaded
    ? inZone
        .filter(
          (row) =>
            row.tunnel !== "pending" &&
            row.tunnel !== "failed" &&
            !row.hostname.startsWith("*.")
        )
        .map((row) => ({ hostname: row.hostname, tunnel: !!row.tunnel }))
    : saved
  const noHostname = inZone.some(
    (row) => row.tunnel && row.tunnel !== "configured"
  )
    ? t("cdn.tunnelNotReady")
    : inZone.length
      ? t("cdn.wildcardOnly")
      : t("cdn.noHostname")
  const externalError = access.error ?? connection.error ?? zones.error
  // Queries keep their last data after an error or a disconnection, so the
  // lists alone do not prove that Cloudflare is still usable. An app already
  // on the external CDN must keep its settings reachable.
  const externalAvailable =
    config.mode === "external" ||
    (!externalError &&
      !!connection.data?.connected &&
      !!loaded &&
      hostnames.length > 0)
  const externalHint = externalAvailable
    ? null
    : externalError
      ? cloudflareMessage(externalError)
      : access.data && !hasPublicHostname
        ? t("cdn.externalNeedsDomain")
        : access.data && connection.data && !connection.data.connected
          ? t("cdn.externalNeedsCloudflare")
          : loaded
            ? noHostname
            : null
  const viaTunnel = hostnames.some(
    (row) => row.hostname === cloudflareHostname && row.tunnel
  )
  const minimum = cloudflareMinimumTtl(zone?.plan)
  // Cloudflare refuses access to the zone: only a local disable can succeed.
  // A running retry clears the error, so read the choice from its variables.
  const zoneRefused = update.isPending
    ? !!update.variables.disableLocally
    : !!update.error &&
      [403, 404].includes(update.error.status) &&
      update.error.code.startsWith("CF_")
  const pending =
    update.isPending || updateCloudflare.isPending || preview.isPending
  // Domains, tunnels and the connection also change in other tabs, and none of
  // these lists is polled: read them again when the user is about to choose.
  const refreshAvailability = () => {
    void refetchCdn()
    void refetchCloudflare()
    void access.refetch()
    if (orgSlug) void connection.refetch()
    if (connection.data?.connected && hasPublicHostname) void zones.refetch()
  }
  const changeMode = (next: CdnMode) => {
    setMode(next)
    setFormError(null)
    if (next === "external" && config.mode !== "external") {
      setTtl("7200")
      setPathsText("/assets/*")
    } else {
      setTtl(String(config.cache_ttl_s))
      setPathsText(pathsToText(config.cache_paths))
    }
    // The field is hidden when off: drop an unsaved, possibly invalid edit.
    if (next === "off") setHeadersText(headersToText(config.headers))
  }

  React.useEffect(() => {
    if (!data) return
    setMode(data.mode)
    setTtl(String(data.cache_ttl_s))
    setPathsText(pathsToText(data.cache_paths))
    setCompression(data.compression)
    setImageOptim(data.image_optim)
    setHeadersText(headersToText(data.headers))
    setFormError(null)
  }, [data])

  React.useEffect(() => {
    if (!cloudflare) return
    setCloudflareZoneId(cloudflare.zone_id ?? "")
    setCloudflareHostname(cloudflare.hostname ?? "")
    setCloudflareOrigin(cloudflare.origin ?? "")
  }, [cloudflare])

  const handleSave = (): void => {
    setFormError(null)
    const ttlSeconds = ttl.trim() ? Number(ttl) : Number.NaN
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < 0 || ttlSeconds > 86400) {
      setFormError(t("cdn.ttlRange"))
      return
    }

    const cachePaths = parsePaths(pathsText)
    const invalidPath = cachePaths.find((path) => !path.startsWith("/"))
    if (invalidPath) {
      setFormError(t("cdn.cachePathMustStart", { path: invalidPath }))
      return
    }

    let headers: Record<string, string>
    try {
      headers = parseHeaders(headersText)
    } catch (err) {
      setFormError(err instanceof Error ? err.message : t("cdn.invalidHeaders"))
      return
    }

    if (mode === "external") {
      if (!zone) {
        setFormError(t("cdn.zoneIdRequired"))
        return
      }
      if (!cloudflareHostname.trim()) {
        setFormError(t("cdn.hostnameRequired"))
        return
      }
      if (!viaTunnel && !cloudflareOrigin.trim()) {
        setFormError(t("cdn.originRequired"))
        return
      }
      if (ttlSeconds > 0 && ttlSeconds < minimum) {
        setFormError(t("cloudflare:minimum", { seconds: minimum }))
        return
      }
      const selected: CloudflareManagedCdn = {
        zone_id: zone.id,
        zone_name: zone.name,
        hostname: cloudflareHostname.trim().toLowerCase(),
        ...(viaTunnel ? {} : { origin: cloudflareOrigin.trim() }),
        cache_ttl_s: ttlSeconds,
        cache_paths: cachePaths,
        cache_all: !cachePaths.length || cachePaths.includes("/*"),
        headers,
      }
      updateCloudflare.reset()
      preview.mutate(selected, {
        onSuccess: () => setReview(selected),
        onError: (err) => setFormError(cloudflareMessage(err)),
      })
      return
    }

    const selected: CdnConfig = {
      mode,
      cache_ttl_s: ttlSeconds,
      cache_paths: cachePaths,
      compression,
      image_optim: imageOptim,
      headers,
      external_provider: null,
    }
    if (config.mode === "external") {
      update.reset()
      setDisable(selected)
    } else update.mutate({ appId, config: selected })
  }

  if (isLoading) {
    return <Skeleton className="h-20 rounded-2xl" />
  }

  if (error) {
    return (
      <Alert variant="destructive">
        <AlertDescription>{error.message}</AlertDescription>
      </Alert>
    )
  }

  return (
    <>
      <Card data-app-id={appId} aria-label={t("cdn.title")}>
        <CardHeader className="max-sm:has-data-[slot=card-action]:grid-cols-1">
          <CardTitle>
            <h2>{t("cdn.cachingTitle")}</h2>
          </CardTitle>
          <CardDescription>{t(`cdn.modeHint.${mode}`)}</CardDescription>
          <CardAction className="max-sm:col-start-1 max-sm:row-span-1 max-sm:row-start-3 max-sm:mt-2 max-sm:justify-self-start">
            <Select
              value={mode}
              onValueChange={(value) => changeMode(value as CdnMode)}
              onOpenChange={(open) => {
                if (open) refreshAvailability()
              }}
            >
              <SelectTrigger
                id="cdn-mode"
                className="w-44"
                aria-label={t("cdn.mode")}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="off">{t("cdn.off")}</SelectItem>
                <SelectItem value="internal">{t("cdn.internal")}</SelectItem>
                <TooltipProvider>
                  <Tooltip>
                    {/* A disabled item gets no pointer events: hover its wrapper. */}
                    <TooltipTrigger asChild>
                      <div>
                        <SelectItem
                          value="external"
                          disabled={!externalAvailable}
                        >
                          {t("cdn.external")}
                        </SelectItem>
                      </div>
                    </TooltipTrigger>
                    {externalHint && (
                      <TooltipContent side="right" sideOffset={8}>
                        {externalHint}
                      </TooltipContent>
                    )}
                  </Tooltip>
                </TooltipProvider>
              </SelectContent>
            </Select>
          </CardAction>
        </CardHeader>

        {(mode !== "off" || data?.warning || formError || externalHint) && (
          <CardContent className="space-y-5">
            {externalHint && (
              <p className="text-xs leading-5 text-muted-foreground">
                {externalHint}
                {orgSlug && connection.data?.connected === false && (
                  <>
                    {" "}
                    <Link
                      className="font-medium text-foreground underline underline-offset-2"
                      to="/orgs/$orgSlug/cloudflare"
                      params={{ orgSlug }}
                      search={{ tab: "connection" }}
                    >
                      {t("cloudflare:connect")}
                    </Link>
                  </>
                )}
              </p>
            )}
            {data?.warning ? (
              <Alert>
                <AlertDescription>
                  {data.warning.startsWith("CF_")
                    ? cloudflareMessage(data.warning)
                    : data.warning}
                </AlertDescription>
              </Alert>
            ) : null}

            {mode === "external" ? (
              <div className="grid gap-4 md:grid-cols-2">
                <div className="space-y-4 md:col-span-2">
                  <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                    <p className="text-sm">
                      <span className="text-muted-foreground">
                        {t("cdn.syncStatus")}
                      </span>{" "}
                      <span className="font-medium">
                        {cloudflare?.status ? (
                          t("cloudflare:syncState." + cloudflare.status)
                        ) : cloudflareLoading ? (
                          <span
                            aria-busy="true"
                            className="inline-block h-4 w-24 skeleton-surface rounded align-middle"
                          />
                        ) : (
                          t("cdn.notConfigured")
                        )}
                      </span>
                    </p>
                    <div className="flex items-center gap-3">
                      {orgSlug && (
                        <Link
                          className="text-sm font-medium underline underline-offset-2"
                          to="/orgs/$orgSlug/cloudflare"
                          params={{ orgSlug }}
                          search={{ tab: "connection" }}
                        >
                          {t(
                            connection.data?.connected
                              ? "cloudflare:manage"
                              : "cloudflare:connect"
                          )}
                        </Link>
                      )}
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => setGuideOpen(true)}
                      >
                        <RiQuestionLine className="size-4" aria-hidden="true" />
                        {t("cdn.guide")}
                      </Button>
                    </div>
                  </div>
                  <Problem
                    error={connection.error ?? zones.error}
                    retry={() =>
                      void (connection.error
                        ? connection.refetch()
                        : zones.refetch())
                    }
                    busy={connection.isFetching || zones.isFetching}
                  />
                  {(connection.isLoading || zones.isLoading) && (
                    <div className="space-y-2">
                      <Label>{t("cloudflare:zone")}</Label>
                      <Skeleton aria-busy="true" className="h-8" />
                    </div>
                  )}
                  {zones.data && (
                    <Choice
                      label={t("cloudflare:zone")}
                      value={zone?.id ?? ""}
                      placeholder={t("cloudflare:chooseZone")}
                      onChange={(id) => {
                        setCloudflareZoneId(id)
                        setCloudflareHostname("")
                      }}
                      options={zones.data.map((z) => ({
                        value: z.id,
                        label: z.name + (z.plan ? " · " + z.plan : ""),
                      }))}
                    />
                  )}
                </div>
                <div className="space-y-2">
                  <Choice
                    label={t("cdn.proxiedHostname")}
                    value={cloudflareHostname}
                    placeholder={t("cdn.chooseHostname")}
                    onChange={(hostname) => {
                      setCloudflareHostname(hostname)
                      setCloudflareZoneId("")
                      setFormError(null)
                    }}
                    options={hostnames.map((row) => ({
                      value: row.hostname,
                      label: row.hostname,
                    }))}
                  />
                  <Problem
                    error={access.error}
                    retry={() => void access.refetch()}
                    busy={access.isFetching}
                  />
                  {loaded && !hostnames.length && !externalHint && (
                    <p className="text-xs leading-5 text-muted-foreground">
                      {noHostname}
                    </p>
                  )}
                </div>
                <div className="space-y-2">
                  <Label htmlFor="cloudflare-origin">
                    {t("cdn.originTarget")}
                  </Label>
                  <Input
                    id="cloudflare-origin"
                    value={viaTunnel ? t("cdn.originTunnel") : cloudflareOrigin}
                    disabled={viaTunnel}
                    placeholder={t("cdn.originPlaceholder")}
                    onChange={(event) => {
                      setCloudflareOrigin(event.target.value)
                      setFormError(null)
                    }}
                  />
                </div>
                {cloudflare?.status && cloudflare.status !== "disabled" && (
                  <div
                    className="space-y-2 rounded-lg bg-panel-inset p-3 text-xs md:col-span-2"
                    role="status"
                  >
                    <p>
                      {t("cloudflare:step.cache")} · {t("cloudflare:step.dns")}{" "}
                      · {t("cloudflare:step.caddy")}
                    </p>
                    {cloudflare.sync_step && (
                      <p className="font-medium">
                        {t("cloudflare:currentStep", {
                          step: t("cloudflare:step." + cloudflare.sync_step),
                        })}
                      </p>
                    )}
                    {cloudflare.last_sync_error && (
                      <Problem error={cloudflare.last_sync_error} />
                    )}
                    {cloudflare.last_purge_error && (
                      <Problem error={cloudflare.last_purge_error} />
                    )}
                    {cloudflare.last_purged_at && (
                      <p>
                        {t("cloudflare:lastPurge", {
                          date: new Date(
                            cloudflare.last_purged_at
                          ).toLocaleString(i18n.language),
                        })}
                      </p>
                    )}
                  </div>
                )}
              </div>
            ) : null}

            {mode !== "off" && (
              <>
                {mode === "internal" && (
                  <div className="divide-y divide-border rounded-lg bg-panel-inset px-3 shadow-[0_1px_1px_0_#0000000d] dark:shadow-[0_1px_1px_0_#00000024]">
                    <ToggleRow
                      id="cdn-compression"
                      title={t("cdn.compression")}
                      description={t("cdn.compressionDesc")}
                      checked={compression}
                      onCheckedChange={setCompression}
                    />
                    <ToggleRow
                      id="cdn-image-optim"
                      title={t("cdn.imageOptim")}
                      description={t("cdn.imageOptimDesc")}
                      checked={imageOptim}
                      onCheckedChange={setImageOptim}
                    />
                  </div>
                )}

                <div className="space-y-2">
                  <Label htmlFor="cdn-ttl">{t("cdn.ttl")}</Label>
                  <Input
                    id="cdn-ttl"
                    numeric
                    min={0}
                    max={86400}
                    value={ttl}
                    className="max-w-40"
                    onChange={(event) => {
                      setTtl(event.target.value)
                      setFormError(null)
                    }}
                  />
                  {mode === "external" && (
                    <p className="text-xs text-muted-foreground">
                      {t("cloudflare:minimum", { seconds: minimum })}
                    </p>
                  )}
                </div>

                <div className="space-y-2">
                  <Label htmlFor="cdn-paths">{t("cdn.cachePaths")}</Label>
                  <Textarea
                    id="cdn-paths"
                    value={pathsText}
                    placeholder={"/assets/*\n/images/*"}
                    className="min-h-20 font-mono text-sm"
                    onChange={(event) => {
                      setPathsText(event.target.value)
                      setFormError(null)
                    }}
                  />
                  {mode === "internal" && (
                    <p className="text-xs text-muted-foreground">
                      {t("cdn.internalPathsHint")}
                    </p>
                  )}
                  {mode === "external" && (
                    <p className="text-xs text-muted-foreground">
                      {t("cloudflare:pathsHint")}
                    </p>
                  )}
                </div>

                <div className="space-y-2">
                  <Label htmlFor="cdn-headers">{t("cdn.headersJson")}</Label>
                  <Textarea
                    id="cdn-headers"
                    value={headersText}
                    placeholder={`{\n  "X-Content-Type-Options": "nosniff"\n}`}
                    className="min-h-28 font-mono text-sm"
                    onChange={(event) => {
                      setHeadersText(event.target.value)
                      setFormError(null)
                    }}
                  />
                </div>
              </>
            )}

            {formError ? (
              <p role="alert" className="text-sm text-destructive">
                {formError}
              </p>
            ) : null}
          </CardContent>
        )}

        {(mode !== "off" || config.mode !== "off") && (
          <CardFooter className="flex flex-wrap justify-end gap-2">
            <CaddyConfigDialog appId={appId} />
            {mode === "external" &&
              config.mode === "external" &&
              cloudflare?.status &&
              !["disabled", "syncing"].includes(cloudflare.status) &&
              cloudflare.sync_step !== "disable" && (
                <Button
                  variant="outline"
                  type="button"
                  disabled={pending && !updateCloudflare.isPending}
                  loading={updateCloudflare.isPending && !review}
                  onClick={() => updateCloudflare.mutate({ appId, sync: true })}
                >
                  {cloudflare.status === "failed"
                    ? t("cloudflare:resume")
                    : t("cloudflare:resync")}
                </Button>
              )}
            {mode === "external" && cloudflare?.configured ? (
              <Button
                variant="outline"
                className="border-transparent bg-cloudflare text-neutral-950 hover:border-transparent hover:bg-cloudflare/85 dark:border-transparent dark:bg-cloudflare dark:hover:bg-cloudflare/85"
                onClick={() => setPurge(true)}
                disabled={pending}
              >
                <RiDeleteBin6Line className="size-4" aria-hidden="true" />
                {t("cloudflare:apps.purge")}
              </Button>
            ) : null}
            <Button
              onClick={handleSave}
              disabled={
                (mode === "external" &&
                  (!externalAvailable || !connection.data?.connected)) ||
                (pending && !preview.isPending && !update.isPending)
              }
              loading={preview.isPending || (update.isPending && !disable)}
            >
              {update.isPending || updateCloudflare.isPending
                ? t("cdn.saving")
                : mode === "external"
                  ? t("cloudflare:reviewCdn")
                  : t("cdn.saveCdn")}
            </Button>
          </CardFooter>
        )}
      </Card>
      {review && preview.data && (
        <Confirmation
          title={t("cloudflare:reviewCdn")}
          description={t("cloudflare:review." + preview.data.action, {
            type: preview.data.type,
            host: review.hostname,
            origin: preview.data.origin,
          })}
          pending={updateCloudflare.isPending}
          error={updateCloudflare.error}
          confirm={t("cdn.saveCdn")}
          onClose={() => setReview(null)}
          onConfirm={() =>
            updateCloudflare.mutate(
              { appId, config: review },
              { onSuccess: () => setReview(null) }
            )
          }
        >
          <p className="text-sm break-all">
            {t("cdn.ttl")} · {review.cache_ttl_s}
          </p>
          <p className="text-sm break-all">
            {review.cache_all && review.cache_ttl_s > 0
              ? t("cloudflare:allPaths")
              : review.cache_paths.join(", ")}
          </p>
        </Confirmation>
      )}
      {disable && (
        <Confirmation
          title={t("cloudflare:disableTitle")}
          description={t(
            zoneRefused
              ? "cloudflare:disableLocallyHint"
              : "cloudflare:disableHint"
          )}
          confirm={zoneRefused ? t("cloudflare:disableLocally") : undefined}
          pending={update.isPending}
          error={update.error}
          onClose={() => setDisable(null)}
          onConfirm={() =>
            update.mutate(
              { appId, config: disable, disableLocally: zoneRefused },
              { onSuccess: () => setDisable(null) }
            )
          }
        />
      )}
      {purge && cloudflare?.hostname && (
        <PurgeDialog
          appId={appId}
          host={cloudflare.hostname}
          onClose={() => setPurge(false)}
        />
      )}
      <CloudflareGuideAside open={guideOpen} onOpenChange={setGuideOpen} />
    </>
  )
}

function CloudflareGuideAside({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}): React.JSX.Element {
  const { t } = useTranslation("apps")
  const [preview, setPreview] = React.useState<GuideImagePreview | null>(null)

  React.useEffect(() => {
    if (!open) setPreview(null)
  }, [open])

  React.useEffect(() => {
    if (!open) return
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return
      if (preview) {
        setPreview(null)
        return
      }
      onOpenChange(false)
    }
    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [onOpenChange, open, preview])

  return (
    <>
      <button
        type="button"
        aria-label={t("cdn.closeGuideAria")}
        className={
          open
            ? "fixed inset-0 z-40 bg-background/30 md:bg-transparent"
            : "pointer-events-none fixed inset-0 z-40 hidden"
        }
        onClick={() => onOpenChange(false)}
      />
      <aside
        aria-label={t("cdn.guideAria")}
        aria-hidden={!open}
        inert={!open}
        className={[
          "fixed inset-y-0 right-0 z-50 flex w-full max-w-[520px] flex-col border-l border-border bg-background transition-transform duration-200 ease-out",
          open ? "translate-x-0 shadow-2xl" : "translate-x-full",
        ].join(" ")}
      >
        <div className="flex items-start justify-between gap-4 border-b border-border px-5 py-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <RiCloudLine className="size-4 text-muted-foreground" />
              <p className="text-sm font-semibold">{t("cdn.guideTitle")}</p>
            </div>
            <p className="text-xs text-muted-foreground">
              {t("cdn.guideSubtitle")}
            </p>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            onClick={() => onOpenChange(false)}
          >
            <RiCloseLine className="size-4" aria-hidden="true" />
            <span className="sr-only">{t("cdn.closeGuide")}</span>
          </Button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-5">
          <div className="space-y-5">
            <GuideStep
              number="1"
              title={t("cdn.step1Title")}
              copy={t("cdn.step1Copy")}
            >
              <GuideImage
                src={CLOUDFLARE_GUIDE_IMAGES.customize}
                alt={t("cdn.step1Alt")}
                caption={t("cdn.step1Caption")}
                imageClassName="h-48 object-cover object-left-top"
                onPreview={setPreview}
              />
            </GuideStep>

            <GuideStep
              number="2"
              title={t("cdn.step2Title")}
              copy={t("cdn.step2Copy")}
            >
              <GuideImage
                src={CLOUDFLARE_GUIDE_IMAGES.customize}
                alt={t("cdn.step2Alt")}
                caption={t("cdn.step2Caption")}
                onPreview={setPreview}
              />
            </GuideStep>

            <GuideStep
              number="3"
              title={t("cdn.step3Title")}
              copy={t("cdn.step3Copy")}
            >
              <div className="space-y-3">
                <GuideImage
                  src={CLOUDFLARE_GUIDE_IMAGES.customize}
                  alt={t("cdn.step3Alt")}
                  caption={t("cdn.step3Caption")}
                  imageClassName="h-56 object-cover object-[52%_44%]"
                  onPreview={setPreview}
                />
                <div className="space-y-2">
                  <PermissionLine scope="Zone" name="Zone" level="Read" />
                  <PermissionLine scope="Zone" name="DNS" level="Edit" />
                  <PermissionLine
                    scope="Zone"
                    name="Cache Purge"
                    level="Purge"
                  />
                  <PermissionLine
                    scope="Zone"
                    name="Cache Rules"
                    level="Edit"
                  />
                  <PermissionLine
                    scope="Account"
                    name="Rulesets"
                    level="Edit"
                  />
                  <PermissionLine
                    scope="Account"
                    name="Filter Lists"
                    level="Edit"
                  />
                </div>
              </div>
            </GuideStep>

            <GuideStep
              number="4"
              title={t("cdn.step4Title")}
              copy={t("cdn.step4Copy")}
            >
              <GuideImage
                src={CLOUDFLARE_GUIDE_IMAGES.summary}
                alt={t("cdn.step4Alt")}
                caption={t("cdn.step4Caption")}
                onPreview={setPreview}
              />
            </GuideStep>

            <GuideStep
              number="5"
              title={t("cdn.step5Title")}
              copy={t("cdn.step5Copy")}
            >
              <GuideImage
                src={CLOUDFLARE_GUIDE_IMAGES.complete}
                alt={t("cdn.step5Alt")}
                caption={t("cdn.step5Caption")}
                onPreview={setPreview}
              />
            </GuideStep>

            <GuideStep
              number="6"
              title={t("cdn.step6Title")}
              copy={t("cdn.step6Copy")}
            >
              <ScreenshotFrame title={t("cdn.ploydokFields")}>
                <div className="space-y-2">
                  <MockRow
                    label={t("cdn.mockHostname")}
                    value="app.example.com"
                  />
                  <MockRow
                    label={t("cdn.mockOrigin")}
                    value="origin.example.com"
                  />
                  <MockRow label={t("cdn.cachePaths")} value="/assets/*" />
                </div>
              </ScreenshotFrame>
            </GuideStep>
          </div>
        </div>

        <div className="border-t border-border px-5 py-4">
          <div className="flex flex-wrap gap-2">
            <a
              href="https://dash.cloudflare.com/profile/api-tokens"
              target="_blank"
              rel="noreferrer"
              className="inline-flex h-9 items-center justify-center gap-2 rounded-md border border-border px-3 text-sm font-medium hover:bg-muted"
            >
              {t("cdn.openTokens")}
              <RiExternalLinkLine className="size-4" aria-hidden="true" />
            </a>
            <a
              href="https://developers.cloudflare.com/fundamentals/api/get-started/create-token/"
              target="_blank"
              rel="noreferrer"
              className="inline-flex h-9 items-center justify-center gap-2 rounded-md border border-border px-3 text-sm font-medium hover:bg-muted"
            >
              {t("cdn.cloudflareDocs")}
              <RiExternalLinkLine className="size-4" aria-hidden="true" />
            </a>
          </div>
        </div>
      </aside>

      {preview ? (
        <GuideImageLightbox image={preview} onClose={() => setPreview(null)} />
      ) : null}
    </>
  )
}

function GuideStep({
  number,
  title,
  copy,
  children,
}: {
  number: string
  title: string
  copy: string
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <section className="grid gap-3">
      <div className="flex gap-3">
        <div className="flex size-6 shrink-0 items-center justify-center rounded-full bg-primary text-xs font-semibold text-primary-foreground">
          {number}
        </div>
        <div className="space-y-1">
          <h3 className="text-sm font-medium">{title}</h3>
          <p className="text-xs leading-5 text-muted-foreground">{copy}</p>
        </div>
      </div>
      {children}
    </section>
  )
}

function GuideImage({
  src,
  alt,
  caption,
  imageClassName,
  onPreview,
}: {
  src: string
  alt: string
  caption: string
  imageClassName?: string
  onPreview: (image: GuideImagePreview) => void
}): React.JSX.Element {
  const { t } = useTranslation("apps")
  return (
    <figure className="overflow-hidden rounded-lg border border-border bg-muted/30">
      <button
        type="button"
        className="group relative block w-full cursor-zoom-in bg-background text-left"
        onClick={() => onPreview({ src, alt, caption })}
      >
        <img
          src={src}
          alt={alt}
          loading="lazy"
          className={[
            "block w-full bg-background object-contain",
            imageClassName ?? "",
          ].join(" ")}
        />
        <span className="absolute right-2 bottom-2 rounded-md border border-border bg-background/95 px-2 py-1 text-[11px] font-medium text-foreground opacity-0 shadow-sm transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100">
          {t("cdn.viewLarger")}
        </span>
      </button>
      <figcaption className="border-t border-border px-3 py-2 text-[11px] leading-4 text-muted-foreground">
        {caption}
      </figcaption>
    </figure>
  )
}

function GuideImageLightbox({
  image,
  onClose,
}: {
  image: GuideImagePreview
  onClose: () => void
}): React.JSX.Element {
  const { t } = useTranslation("apps")
  return (
    <div
      className="fixed inset-0 z-[70] bg-background/95 px-4 py-4 backdrop-blur-sm md:px-8 md:py-6"
      role="dialog"
      aria-modal="true"
      aria-label={t("cdn.previewAria")}
      onClick={onClose}
    >
      <div className="mx-auto flex h-full max-w-7xl flex-col gap-3">
        <div
          className="flex items-center justify-between gap-3"
          onClick={(event) => event.stopPropagation()}
        >
          <p className="min-w-0 truncate text-sm font-medium">
            {image.caption}
          </p>
          <div className="flex shrink-0 items-center gap-2">
            <a
              href={image.src}
              target="_blank"
              rel="noreferrer"
              className="inline-flex h-9 items-center justify-center gap-2 rounded-md border border-border px-3 text-sm font-medium hover:bg-muted"
            >
              {t("cdn.openFile")}
              <RiExternalLinkLine className="size-4" aria-hidden="true" />
            </a>
            <Button
              type="button"
              variant="outline"
              size="icon-sm"
              onClick={onClose}
            >
              <RiCloseLine className="size-4" aria-hidden="true" />
              <span className="sr-only">{t("cdn.closePreview")}</span>
            </Button>
          </div>
        </div>
        <div
          className="min-h-0 flex-1 overflow-auto rounded-lg border border-border bg-background p-2"
          onClick={(event) => event.stopPropagation()}
        >
          <img
            src={image.src}
            alt={image.alt}
            className="mx-auto block max-h-[calc(100vh-8rem)] w-auto max-w-full object-contain"
          />
        </div>
      </div>
    </div>
  )
}

function ScreenshotFrame({
  title,
  children,
}: {
  title: string
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <div className="overflow-hidden rounded-lg border border-border bg-muted/30">
      <div className="flex items-center gap-2 border-b border-border bg-muted px-3 py-2">
        <span className="size-2 rounded-full bg-destructive/70" />
        <span className="size-2 rounded-full bg-yellow-500/70" />
        <span className="size-2 rounded-full bg-emerald-500/70" />
        <span className="ml-2 truncate font-mono text-[11px] text-muted-foreground">
          {title}
        </span>
      </div>
      <div className="p-3">{children}</div>
    </div>
  )
}

function MockRow({
  label,
  value,
}: {
  label: string
  value: string
}): React.JSX.Element {
  return (
    <div className="grid grid-cols-[110px_1fr] items-center gap-2 rounded-md border border-border bg-background px-3 py-2">
      <span className="text-[11px] text-muted-foreground">{label}</span>
      <span className="truncate font-mono text-[11px]">{value}</span>
    </div>
  )
}

function PermissionLine({
  scope,
  name,
  level,
}: {
  scope: string
  name: string
  level: string
}): React.JSX.Element {
  return (
    <div className="grid grid-cols-[64px_1fr_64px] items-center gap-2 rounded-md border border-border bg-background px-3 py-2 text-[11px]">
      <span className="text-muted-foreground">{scope}</span>
      <span className="font-medium">{name}</span>
      <span className="rounded bg-muted px-2 py-0.5 text-center text-muted-foreground">
        {level}
      </span>
    </div>
  )
}

function ToggleRow({
  id,
  title,
  description,
  checked,
  onCheckedChange,
}: {
  id: string
  title: string
  description: string
  checked: boolean
  onCheckedChange: (checked: boolean) => void
}): React.JSX.Element {
  return (
    <div className="flex items-center justify-between gap-4 py-3">
      <div className="space-y-1">
        <Label htmlFor={id}>{title}</Label>
        <p className="text-xs text-muted-foreground">{description}</p>
      </div>
      <Switch id={id} checked={checked} onCheckedChange={onCheckedChange} />
    </div>
  )
}
