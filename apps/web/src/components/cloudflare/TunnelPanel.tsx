// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { Link } from "@tanstack/react-router"
import { RiAddLine, RiCloudLine, RiRefreshLine } from "@remixicon/react"
import { useTranslation } from "react-i18next"
import { Badge } from "@workspace/ui/components/badge"
import { Button } from "@workspace/ui/components/button"
import { Label } from "@workspace/ui/components/label"
import { Switch } from "@workspace/ui/components/switch"
import { Skeleton } from "@workspace/ui/components/skeleton"
import {
  CLOUDFLARED_VERSION,
  CloudflareHostnameSchema,
  cloudflareZoneForHostname,
} from "@ploydok/shared"
import {
  cloudflareMessage,
  useCloudflareAction,
  useTunnels,
} from "../../lib/cloudflare"
import { ShellPanel } from "../layout/AppShell"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../i18n/dialog"
import { DeleteDialog } from "../i18n/delete-dialog"
import { CdnRemovalAlert } from "../domains/CdnRemovalAlert"
import { Choice, Confirmation, Problem, TextField } from "./Controls"
import type {
  CloudflareTunnel,
  CloudflareTunnelList,
  CloudflareTunnelRoute,
  CloudflareZone,
} from "@ploydok/shared"

type TunnelAction =
  | { kind: "new" | "manual" }
  | { kind: "route"; tunnel: CloudflareTunnel; route?: CloudflareTunnelRoute }
  | { kind: "install" | "start" | "stop" | "delete"; tunnel: CloudflareTunnel }
  | { kind: "remove"; tunnel: CloudflareTunnel; route: CloudflareTunnelRoute }

type TunnelProps = {
  org: string
  accountId: string
  zones: Array<CloudflareZone>
}

export function TunnelDialog({
  org,
  accountId,
  zones,
  apps,
  action,
  close,
}: TunnelProps & {
  apps: CloudflareTunnelList["applications"]
  action: TunnelAction
  close: () => void
}) {
  const { t } = useTranslation(["cloudflare", "common"])
  const mutate = useCloudflareAction(org)
  const [name, setName] = React.useState("")
  const [token, setToken] = React.useState("")
  const editing = action.kind === "route" ? action.route : undefined
  const [hostname, setHostname] = React.useState(editing?.hostname ?? "")
  const [target, setTarget] = React.useState(editing?.appId ?? "")
  const [access, setAccess] = React.useState(editing?.requireAccess ?? false)
  const [install, setInstall] = React.useState(false)
  const [deleteDns, setDeleteDns] = React.useState(false)
  const active = mutate.isPending
  const domain = hostname.trim().toLowerCase()
  const zone = cloudflareZoneForHostname(zones, domain)
  const tunnel = "tunnel" in action ? action.tunnel : null
  const path = "/tunnels/" + (tunnel?.id ?? "")
  const kind = action.kind
  const version = CLOUDFLARED_VERSION
  const config = { onSuccess: close }

  if (action.kind === "remove") {
    const route = action.route
    return (
      <DeleteDialog
        kind="route"
        name={route.hostname}
        description={t("tunnelHint.remove", { host: route.hostname })}
        action={route.cdn ? t("removeRouteCdn") : undefined}
        open
        onOpenChange={(open) => {
          if (!open) close()
        }}
        errorMessage={cloudflareMessage}
        onConfirm={() =>
          mutate.mutateAsync({
            method: "DELETE",
            path: path + "/routes/" + route.hostname,
            body: {
              confirm: route.hostname,
              deleteDns,
              removeCdn: route.cdn,
            },
            success: deleteDns ? "routeDeleted" : "routeKeptDns",
          })
        }
      >
        {route.cdn && <CdnRemovalAlert hostname={route.hostname} />}
        {route.dnsRecordId ? (
          <div className="flex items-center gap-3">
            <Switch
              id="cf-delete-dns"
              checked={deleteDns}
              onCheckedChange={setDeleteDns}
              disabled={active}
            />
            <Label htmlFor="cf-delete-dns">{t("alsoDelete")}</Label>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">{t("dnsRetained")}</p>
        )}
      </DeleteDialog>
    )
  }

  if (action.kind === "delete") {
    return (
      <DeleteDialog
        kind="tunnel"
        name={action.tunnel.name}
        open
        onOpenChange={(open) => {
          if (!open) close()
        }}
        errorMessage={cloudflareMessage}
        onConfirm={() =>
          mutate.mutateAsync({
            method: "DELETE",
            path,
            body: { confirm: action.tunnel.name },
            success: "tunnelDeleted",
          })
        }
      />
    )
  }

  const title = t("tunnelAction." + kind, { name: tunnel?.name })
  const description = t("tunnelHint." + kind, { name: tunnel?.name, version })

  if (kind === "install" || kind === "start" || kind === "stop") {
    return (
      <Confirmation
        title={title}
        description={description}
        pending={active}
        error={mutate.error}
        onClose={close}
        onConfirm={() =>
          mutate.mutate(
            {
              method: "POST",
              path: path + "/connector",
              body: { action: kind },
              success: "connectorChanged",
            },
            config
          )
        }
      />
    )
  }

  const valid =
    kind === "route"
      ? !!zone &&
        !!target &&
        CloudflareHostnameSchema.safeParse(domain).success
      : /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(name) &&
        (kind === "new" || token.trim().length >= 20)
  const submit = (event: React.FormEvent) => {
    event.preventDefault()
    if (!valid || active) return
    if (kind === "route" && zone) {
      mutate.mutate(
        {
          method: "PUT",
          path: path + "/routes",
          body: {
            zoneId: zone.id,
            hostname: domain,
            appId: target,
            requireAccess: access,
            previousOrigin: editing?.origin,
          },
          success: "routeAdded",
        },
        config
      )
    } else if (kind === "manual") {
      mutate.mutate(
        {
          method: "POST",
          path: "/connectors",
          body: { name, token: token.trim() },
          success: "connectorQueued",
        },
        config
      )
    } else if (kind === "new") {
      mutate.mutate(
        {
          method: "POST",
          path: "/tunnels",
          body: { accountId, name, install },
          success: install ? "connectorQueued" : "tunnelCreated",
        },
        config
      )
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(v) => {
        if (!v && !active) close()
      }}
    >
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="break-all">{title}</DialogTitle>
          <DialogDescription className="break-words">
            {description}
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-4"
          onSubmit={submit}
          onChange={() => {
            if (mutate.isError) mutate.reset()
          }}
        >
          {kind === "route" ? (
            <>
              <Choice
                label={t("application")}
                value={target}
                onChange={setTarget}
                placeholder={t("chooseApp")}
                options={apps.map((app) => ({
                  value: app.id,
                  label: app.name + " · " + app.domain,
                  disabled: !["running", "serving"].includes(app.status),
                }))}
              />
              {!apps.some((app) =>
                ["running", "serving"].includes(app.status)
              ) && (
                <p className="text-sm text-muted-foreground">{t("noApps")}</p>
              )}
              <TextField
                label={t("publicHost")}
                readOnly={!!editing}
                value={hostname}
                onChange={(e) => setHostname(e.target.value)}
                required
                hint={
                  zone ? t("dnsScope", { zone: zone.name }) : t("chooseHost")
                }
              />
              {domain && zone && (
                <p className="rounded-lg bg-panel-inset p-3 font-mono text-xs break-all">
                  {domain} → {tunnel?.id}.cfargotunnel.com
                </p>
              )}
              <div className="flex items-center gap-2">
                <Switch
                  id="cf-access"
                  checked={access}
                  onCheckedChange={setAccess}
                />
                <Label htmlFor="cf-access">{t("requireAccess")}</Label>
              </div>
              <p className="text-xs leading-5 text-muted-foreground">
                {t(access ? "accessHint" : "publicHint")}{" "}
                <a
                  className="underline"
                  target="_blank"
                  rel="noopener noreferrer"
                  href="https://one.dash.cloudflare.com/"
                >
                  {t("accessLink")}
                </a>
              </p>
            </>
          ) : (
            <>
              <TextField
                label={t("tunnelName")}
                value={name}
                onChange={(e) => setName(e.target.value)}
                autoComplete="off"
                maxLength={63}
                hint={t("nameHint")}
                required
              />
              {kind === "manual" && (
                <TextField
                  label={t("connectorToken")}
                  type="password"
                  autoComplete="new-password"
                  value={token}
                  onChange={(e) => setToken(e.target.value)}
                  required
                  minLength={20}
                  maxLength={8192}
                />
              )}
              {kind === "new" && (
                <div className="space-y-2">
                  <div className="flex items-center gap-2">
                    <Switch
                      id="cf-install"
                      checked={install}
                      onCheckedChange={setInstall}
                    />
                    <Label htmlFor="cf-install">{t("localConnector")}</Label>
                  </div>
                  <p className="text-xs leading-5 text-muted-foreground">
                    {t(install ? "installHint" : "externalHint", { version })}
                  </p>
                </div>
              )}
            </>
          )}
          <Problem error={mutate.error} />
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={active}
              onClick={close}
            >
              {t("common:cancel")}
            </Button>
            <Button
              type="submit"
              disabled={!valid}
              loading={active}
            >
              {t("tunnelSubmit." + kind)}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export function TunnelPanel({ org, accountId, zones }: TunnelProps) {
  const { t } = useTranslation(["cloudflare", "common"])
  const data = useTunnels(org, accountId)
  const [action, setAction] = React.useState<TunnelAction | null>(null)
  const [refreshing, setRefreshing] = React.useState(false)
  const manual = React.useRef<HTMLButtonElement>(null)
  const refresh = async () => {
    setRefreshing(true)
    try {
      await data.refetch()
    } finally {
      setRefreshing(false)
    }
  }
  return (
    <ShellPanel
      title={t("tabs.tunnels")}
      description={t("tunnelsIntro")}
      action={
        <div className="flex flex-wrap gap-2">
          {accountId && (
            <Button
              size="sm"
              type="button"
              variant="outline"
              loading={refreshing}
              onClick={() => void refresh()}
            >
              <RiRefreshLine aria-hidden="true" />
              {t("common:refresh")}
            </Button>
          )}
          <Button
            ref={manual}
            type="button"
            size="sm"
            variant="outline"
            onClick={() => setAction({ kind: "manual" })}
          >
            {t("manual")}
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={!accountId}
            onClick={() => setAction({ kind: "new" })}
          >
            <RiAddLine aria-hidden="true" />
            {t("tunnelAction.new")}
          </Button>
        </div>
      }
    >
      {!accountId ? (
        <p className="text-sm text-muted-foreground">
          {t("connectForTunnels")}
        </p>
      ) : data.isLoading ? (
        <Skeleton aria-busy="true" className="h-32" />
      ) : data.error ? (
        <Problem
          error={data.error}
          retry={() => void refresh()}
          busy={refreshing}
        />
      ) : !data.data?.tunnels.length ? (
        <p className="rounded-lg bg-panel-inset p-6 text-center text-sm text-muted-foreground">
          {t("noTunnels")}
        </p>
      ) : (
        <div className="space-y-3">
          {data.data.tunnels.map((tunnel) => (
            <article
              key={tunnel.id}
              className="space-y-3 rounded-xl border border-border p-4"
            >
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 space-y-2">
                  <h3 className="flex flex-wrap items-center gap-2 font-medium">
                    <RiCloudLine className="size-4" aria-hidden="true" />
                    <span className="break-all">{tunnel.name}</span>
                    <Badge
                      variant={
                        tunnel.status === "healthy"
                          ? "default"
                          : tunnel.status === "down"
                            ? "destructive"
                            : "outline"
                      }
                    >
                      {t("health." + tunnel.status)}
                    </Badge>
                  </h3>
                  <p className="text-xs leading-5 text-muted-foreground">
                    {t("replicas", { count: tunnel.replicas })} ·{" "}
                    {t("connections", { count: tunnel.connections })}
                    {tunnel.remoteRouteCount !== null &&
                      " · " +
                        t("routeCount", { count: tunnel.remoteRouteCount })}
                  </p>
                  {tunnel.serviceId && (
                    <Link
                      to="/orgs/$orgSlug/services/$id"
                      params={{ orgSlug: org, id: tunnel.serviceId }}
                      className="text-xs font-medium underline underline-offset-2"
                    >
                      {t("viewService")} ·{" "}
                      {t("service." + (tunnel.serviceStatus ?? "unknown"))}
                    </Link>
                  )}
                </div>
                {tunnel.managed ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => setAction({ kind: "route", tunnel })}
                    >
                      {t("addRoute")}
                    </Button>
                    {!tunnel.serviceId ? (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => setAction({ kind: "install", tunnel })}
                      >
                        {t("install")}
                      </Button>
                    ) : (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={
                          !["running", "stopped", "failed"].includes(
                            tunnel.serviceStatus ?? ""
                          )
                        }
                        onClick={() =>
                          setAction({
                            kind:
                              tunnel.serviceStatus === "running"
                                ? "stop"
                                : "start",
                            tunnel,
                          })
                        }
                      >
                        {t(
                          tunnel.serviceStatus === "running" ? "stop" : "start"
                        )}
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="ghost"
                      className="text-destructive"
                      disabled={
                        !!tunnel.routes.length ||
                        !!tunnel.remoteRouteCount ||
                        tunnel.connections > 0 ||
                        !["down", "inactive", "unknown"].includes(
                          tunnel.status
                        ) ||
                        tunnel.serviceStatus === "pending"
                      }
                      onClick={() => setAction({ kind: "delete", tunnel })}
                    >
                      {t("common:delete")}
                    </Button>
                  </div>
                ) : (
                  <Badge variant="outline">{t("unmanaged")}</Badge>
                )}
              </div>
              {tunnel.managed && tunnel.remoteRouteCount === null && (
                <p className="text-xs text-destructive">
                  {t("cannotReadRoutes")}
                </p>
              )}
              {tunnel.routes.map((route) => (
                <div
                  key={route.hostname}
                  className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3"
                >
                  <div className="min-w-0 space-y-1">
                    <p className="text-sm font-medium break-all">
                      {route.hostname} → {route.origin}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {t("routeStatus." + route.status)} ·{" "}
                      {t("originStatus." + route.originStatus)}
                      {route.requireAccess && " · " + t("tabs.access")}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={tunnel.remoteRouteCount === null}
                      onClick={() =>
                        setAction({ kind: "route", tunnel, route })
                      }
                    >
                      {t("editRoute")}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        setAction({ kind: "remove", tunnel, route })
                      }
                    >
                      {t("removeRoute")}
                    </Button>
                  </div>
                </div>
              ))}
            </article>
          ))}
        </div>
      )}
      {action && (
        <TunnelDialog
          action={action}
          org={org}
          accountId={accountId}
          zones={zones}
          apps={data.data?.applications ?? []}
          close={() => {
            if (action.kind === "delete") manual.current?.focus()
            setAction(null)
          }}
        />
      )}
    </ShellPanel>
  )
}
