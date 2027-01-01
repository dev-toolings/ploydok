// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { Link } from "@tanstack/react-router"
import {
  RiAddLine,
  RiArrowDownSLine,
  RiArrowRightUpLine,
  RiBookOpenLine,
  RiLoader4Line,
  RiMoreLine,
  RiRefreshLine,
} from "@remixicon/react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import { Badge } from "@workspace/ui/components/badge"
import { Button } from "@workspace/ui/components/button"
import { cn } from "@workspace/ui/lib/utils"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@workspace/ui/components/dropdown-menu"
import { Label } from "@workspace/ui/components/label"
import { Switch } from "@workspace/ui/components/switch"
import { Skeleton } from "@workspace/ui/components/skeleton"
import {
  CLOUDFLARED_VERSION,
  CloudflareHostnameSchema,
  cloudflareZoneForHostname,
} from "@ploydok/shared"
import { cloudflareMessage, useCloudflareAction } from "../../lib/cloudflare"
import { ShellPanel } from "../layout/AppShell"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "../i18n/dialog"
import { DeleteDialog } from "../i18n/delete-dialog"
import { CdnRemovalAlert } from "../domains/CdnRemovalAlert"
import { Choice, Confirmation, Problem, TextField } from "./Controls"
import { TunnelGuide } from "./TunnelGuide"
import type { useTunnels } from "../../lib/cloudflare"
import type {
  CloudflareForeignTunnel,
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
  returnFocus,
  onInstalled,
}: TunnelProps & {
  apps: CloudflareTunnelList["applications"]
  action: TunnelAction
  close: () => void
  returnFocus?: React.RefObject<HTMLElement | null>
  onInstalled?: (serviceId: string) => void
}) {
  const { t } = useTranslation(["cloudflare", "common"])
  const mutate = useCloudflareAction<{ serviceId?: string | null }>(org)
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
        returnFocus={returnFocus}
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
        returnFocus={returnFocus}
        kind="tunnel"
        name={action.tunnel.name}
        open
        immediate
        onOpenChange={(open) => {
          if (!open) close()
        }}
        errorMessage={cloudflareMessage}
        onConfirm={() => {
          mutate.mutate({
            method: "DELETE",
            path,
            accountId,
            body: { confirm: action.tunnel.name },
          })
          return true
        }}
      />
    )
  }

  const title = t(editing ? "editRoute" : "tunnelAction." + kind, {
    name: tunnel?.name,
  })
  const description = t(editing ? "tunnelHint.edit" : "tunnelHint." + kind, {
    name: tunnel?.name,
    version,
  })

  if (kind === "install" || kind === "start" || kind === "stop") {
    return (
      <Confirmation
        returnFocus={returnFocus}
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
      ? !!zone && !!target && CloudflareHostnameSchema.safeParse(domain).success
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
        {
          onSuccess: ({ serviceId }) => {
            if (serviceId) onInstalled?.(serviceId)
            close()
          },
        }
      )
    } else if (kind === "new") {
      mutate.mutate({
        method: "POST",
        path: "/tunnels",
        body: { accountId, name, install },
        success: install ? "connectorQueued" : "tunnelCreated",
      })
      close()
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(v) => {
        if (!v && !active) close()
      }}
    >
      <DialogContent
        className="max-h-[90dvh] grid-cols-1 overflow-y-auto overscroll-contain sm:max-w-lg max-sm:[&_button:not([role=switch])]:min-h-11 max-sm:[&_input]:h-11 max-sm:[&>[data-slot=dialog-close]]:size-11"
        onCloseAutoFocus={(event) => {
          if (!returnFocus?.current) return
          event.preventDefault()
          returnFocus.current.focus()
        }}
      >
        <DialogHeader>
          <DialogTitle className="pr-9 leading-6 [overflow-wrap:anywhere]">
            {title}
          </DialogTitle>
          <DialogDescription className="break-words">
            {description}
          </DialogDescription>
        </DialogHeader>
        <form
          className="min-w-0 space-y-4"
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
                <Label htmlFor="cf-access" className="max-sm:min-h-11">
                  {t("requireAccess")}
                </Label>
              </div>
              <p className="text-xs leading-5 text-muted-foreground">
                {t(
                  access
                    ? "accessHint"
                    : editing
                      ? "tunnelHint.public"
                      : "publicHint"
                )}{" "}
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
                    <Label htmlFor="cf-install" className="max-sm:min-h-11">
                      {t("localConnector")}
                    </Label>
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
            <Button type="submit" disabled={!valid} loading={active}>
              {t(editing ? "editRoute" : "tunnelSubmit." + kind)}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export function InstallationLink({
  org,
  serviceId,
}: {
  org: string
  serviceId: string
}) {
  const { t } = useTranslation("cloudflare")
  return (
    <p role="status" className="text-sm">
      <Link
        to="/orgs/$orgSlug/services/$id"
        params={{ orgSlug: org, id: serviceId }}
        className="font-medium underline underline-offset-2"
      >
        {t("tunnelPanel.follow")}
      </Link>
    </p>
  )
}

type OpenAction = (action: TunnelAction, opener: HTMLElement) => void

function TunnelMenu({
  tunnel,
  route,
  open,
}: {
  tunnel: CloudflareTunnel
  route?: CloudflareTunnelRoute
  open: OpenAction
}) {
  const { t } = useTranslation(["cloudflare", "common"])
  const trigger = React.useRef<HTMLButtonElement>(null)
  const selected = React.useRef<TunnelAction | null>(null)
  const connector = !tunnel.serviceId
    ? "install"
    : tunnel.serviceStatus === "running"
      ? "stop"
      : "start"
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          ref={trigger}
          type="button"
          variant="ghost"
          size="icon"
          className="size-11 sm:size-8"
          disabled={tunnel.deleting}
          aria-label={t("tunnelPanel.actions", {
            name: route?.hostname ?? tunnel.name,
          })}
        >
          <RiMoreLine aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className="w-56 max-w-[calc(100vw-2rem)]"
        onCloseAutoFocus={(event) => {
          // Wait for the menu to release focus before opening the dialog.
          if (!selected.current || !trigger.current) return
          event.preventDefault()
          open(selected.current, trigger.current)
          selected.current = null
        }}
      >
        {route ? (
          <DropdownMenuItem
            disabled={tunnel.remoteRouteCount === null}
            onSelect={() => {
              selected.current = { kind: "route", tunnel, route }
            }}
          >
            {t("editRoute")}
          </DropdownMenuItem>
        ) : (
          <DropdownMenuItem
            disabled={
              tunnel.serviceStatus === "pending" ||
              (!!tunnel.serviceId &&
                !["running", "stopped", "failed"].includes(
                  tunnel.serviceStatus ?? ""
                ))
            }
            onSelect={() => {
              selected.current = { kind: connector, tunnel }
            }}
          >
            {t(connector)}
          </DropdownMenuItem>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem
          variant="destructive"
          disabled={
            !route &&
            (tunnel.deleting ||
              !!tunnel.routes.length ||
              !!tunnel.remoteRouteCount ||
              tunnel.connections > 0 ||
              !["down", "inactive", "unknown"].includes(tunnel.status) ||
              tunnel.serviceStatus === "pending" ||
              tunnel.serviceStatus === "deleting")
          }
          onSelect={() => {
            selected.current = route
              ? { kind: "remove", tunnel, route }
              : { kind: "delete", tunnel }
          }}
        >
          {route ? t("removeRoute") : t("common:delete")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function TunnelRow({
  org,
  tunnel,
  open,
}: {
  org: string
  tunnel: CloudflareTunnel
  open: OpenAction
}) {
  const { t } = useTranslation(["cloudflare", "common"])
  const [expanded, setExpanded] = React.useState(false)
  const details = React.useId()
  const creating = !!tunnel.creating
  const deleting = tunnel.deleting
  const pending = creating || deleting
  const isExpanded = expanded && !pending
  return (
    <article
      className={cn(
        "rounded-xl bg-panel-inset p-2 transition-colors sm:px-3",
        pending && "bg-panel-inset/60"
      )}
      aria-busy={pending || undefined}
    >
      <h3>
        <Button
          type="button"
          variant="ghost"
          disabled={pending}
          className={cn(
            "h-auto min-h-11 w-full justify-start gap-2 px-1 py-2 text-left whitespace-normal text-foreground sm:px-2",
            pending && "disabled:opacity-100"
          )}
          aria-controls={details}
          aria-expanded={isExpanded}
          onClick={() => setExpanded(!expanded)}
        >
          <RiArrowDownSLine
            aria-hidden="true"
            className={cn(
              isExpanded ? "" : "-rotate-90",
              pending && "opacity-45"
            )}
          />
          <span className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-4 gap-y-1">
            <span
              className={cn(
                "flex min-w-0 flex-wrap items-center gap-2",
                pending && "opacity-45"
              )}
            >
              <span className="text-sm [overflow-wrap:anywhere]">
                {tunnel.name}
              </span>
              {!creating && (
                <Badge
                  variant={
                    tunnel.status === "healthy"
                      ? "success"
                      : tunnel.status === "down"
                        ? "destructive"
                        : tunnel.status === "degraded"
                          ? "warning"
                          : "outline"
                  }
                >
                  {t("health." + tunnel.status)}
                </Badge>
              )}
            </span>
            {creating ? (
              <Badge variant="warning" className="gap-1">
                <RiLoader4Line
                  aria-hidden="true"
                  className="size-3 animate-spin"
                />
                {t("common:creating")}
              </Badge>
            ) : deleting ? (
              <Badge variant="destructive" className="gap-1">
                <RiLoader4Line
                  aria-hidden="true"
                  className="size-3 animate-spin"
                />
                {t("common:deleteDialog.deleting")}
              </Badge>
            ) : tunnel.installError ? (
              <Badge variant="destructive">{t("service.failed")}</Badge>
            ) : tunnel.serviceStatus === "pending" ? (
              <Badge variant="warning" className="gap-1">
                <RiLoader4Line
                  aria-hidden="true"
                  className="size-3 animate-spin"
                />
                {t("service.pending")}
              </Badge>
            ) : (
              <span className="text-xs leading-5 font-normal text-muted-foreground tabular-nums">
                {t("connections", { count: tunnel.connections })}
                {tunnel.remoteRouteCount !== null &&
                  " · " + t("routeCount", { count: tunnel.remoteRouteCount })}
              </span>
            )}
          </span>
        </Button>
      </h3>
      <div
        id={details}
        hidden={!isExpanded}
        className="divide-y divide-border px-1 text-[13px] sm:px-2"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border py-2">
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
            <span className="text-muted-foreground">
              {t("replicas", { count: tunnel.replicas })}
            </span>
            {tunnel.serviceId && (
              <Link
                to="/orgs/$orgSlug/services/$id"
                params={{ orgSlug: org, id: tunnel.serviceId }}
                className="font-medium underline underline-offset-2"
              >
                {t("viewService")} ·{" "}
                {t("service." + (tunnel.serviceStatus ?? "unknown"))}
              </Link>
            )}
            {!tunnel.serviceId && tunnel.serviceStatus === "pending" && (
              <span className="text-muted-foreground">
                {t("service.pending")}
              </span>
            )}
          </div>
          <div className="flex max-w-full items-center gap-1">
            <Button
              variant="outline"
              disabled={pending}
              className="h-auto min-h-11 shrink py-1 whitespace-normal sm:min-h-8"
              onClick={(event) =>
                open({ kind: "route", tunnel }, event.currentTarget)
              }
            >
              {t("addRoute")}
            </Button>
            <TunnelMenu tunnel={tunnel} open={open} />
          </div>
        </div>
        {!pending && tunnel.installError && (
          <p className="py-2 text-destructive">{t("installFailed")}</p>
        )}
        {!pending && tunnel.remoteRouteCount === null && (
          <p className="py-2 text-destructive">{t("cannotReadRoutes")}</p>
        )}
        {tunnel.routes.map((route) => (
          <div
            key={route.hostname}
            className="flex items-center justify-between gap-2 py-2"
          >
            <div className="min-w-0 space-y-1">
              <p className="font-medium [overflow-wrap:anywhere]">
                {route.hostname} → {route.origin}
              </p>
              <p className="text-xs text-muted-foreground">
                {t("routeStatus." + route.status)} ·{" "}
                {t("originStatus." + route.originStatus)}
                {route.requireAccess && " · " + t("tabs.access")}
              </p>
            </div>
            <TunnelMenu tunnel={tunnel} route={route} open={open} />
          </div>
        ))}
      </div>
    </article>
  )
}

function ForeignTunnels({
  tunnels,
  dashboardUrl,
}: {
  tunnels: Array<CloudflareForeignTunnel>
  dashboardUrl: string
}) {
  const { t } = useTranslation("cloudflare")
  return (
    <section className="space-y-2 rounded-xl border border-panel-border bg-panel-inset p-3">
      <h3 className="text-sm font-medium">{t("tunnelPanel.foreignTitle")}</h3>
      <p className="text-[13px] leading-5 text-pretty text-muted-foreground">
        {t("tunnelPanel.foreignHint")}
      </p>
      <ul className="space-y-1">
        {tunnels.map((tunnel) => (
          <li
            key={tunnel.id}
            className="flex flex-wrap items-center gap-2 text-sm"
          >
            <span className="min-w-0 [overflow-wrap:anywhere]">
              {tunnel.name}
            </span>
            <Badge
              variant={
                tunnel.status === "healthy"
                  ? "success"
                  : tunnel.status === "down"
                    ? "destructive"
                    : tunnel.status === "degraded"
                      ? "warning"
                      : "outline"
              }
            >
              {t("health." + tunnel.status)}
            </Badge>
            <a
              href={dashboardUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="text-[13px] font-medium underline underline-offset-2"
              aria-label={t("tunnelPanel.foreignNamed", {
                name: tunnel.name,
                status: t("health." + tunnel.status),
              })}
            >
              {t("tunnelPanel.open")}
            </a>
          </li>
        ))}
      </ul>
    </section>
  )
}

type TunnelPanelProps = TunnelProps & { data: ReturnType<typeof useTunnels> }

export function TunnelPanel(props: TunnelPanelProps) {
  return (
    <AccountTunnels
      key={JSON.stringify([props.org, props.accountId])}
      {...props}
    />
  )
}

function AccountTunnels({ org, accountId, zones, data }: TunnelPanelProps) {
  const { t } = useTranslation(["cloudflare", "common"])
  const [action, setAction] = React.useState<TunnelAction | null>(null)
  const [serviceId, setServiceId] = React.useState<string>()
  const [refreshing, setRefreshing] = React.useState(false)
  const opener = React.useRef<HTMLElement | null>(null)
  const create = React.useRef<HTMLButtonElement>(null)
  const open: OpenAction = (next, trigger) => {
    opener.current = trigger
    setAction(next)
  }
  const refresh = async () => {
    setRefreshing(true)
    try {
      await data.refresh()
    } catch (error) {
      toast.error(cloudflareMessage(error))
    } finally {
      setRefreshing(false)
    }
  }
  const dashboardUrl = accountId
    ? `https://dash.cloudflare.com/${encodeURIComponent(accountId)}/tunnels`
    : "https://dash.cloudflare.com/?to=/:account/tunnels"
  return (
    <ShellPanel className="space-y-3">
      <div className="flex flex-wrap items-start gap-x-6 gap-y-3">
        <div className="min-w-0 flex-1 basis-80 space-y-1">
          <div className="flex min-h-8 items-center gap-2">
            <h2 className="text-sm font-medium">{t("tabs.tunnels")}</h2>
            {accountId && (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-11 sm:size-8"
                title={t("common:refresh")}
                aria-label={t("common:refresh")}
                loading={refreshing}
                onClick={() => void refresh()}
              >
                <RiRefreshLine aria-hidden="true" />
              </Button>
            )}
          </div>
          <p className="max-w-2xl text-[13px] leading-5 text-pretty text-muted-foreground">
            {t("tunnelPanel.description")}
          </p>
        </div>
        <div className="ml-auto flex max-w-full flex-wrap justify-end gap-2">
          <Button asChild variant="outline" className="max-sm:min-h-11">
            <a href={dashboardUrl} target="_blank" rel="noopener noreferrer">
              {t("tunnelPanel.open")}
              <RiArrowRightUpLine aria-hidden="true" />
            </a>
          </Button>
          <Dialog>
            <DialogTrigger asChild>
              <Button
                type="button"
                variant="outline"
                className="max-sm:min-h-11"
              >
                <RiBookOpenLine aria-hidden="true" />
                {t("tunnelGuide.open")}
              </Button>
            </DialogTrigger>
            <DialogContent className="max-h-[90dvh] grid-cols-1 grid-rows-[auto_minmax(0,1fr)] sm:max-w-xl">
              <DialogHeader className="pr-10">
                <DialogTitle>{t("tunnelGuide.title")}</DialogTitle>
                <DialogDescription>{t("tunnelGuide.intro")}</DialogDescription>
              </DialogHeader>
              <div className="min-h-0 overflow-y-auto overscroll-contain pr-1">
                <TunnelGuide />
              </div>
            </DialogContent>
          </Dialog>
          {accountId && !!data.data?.tunnels.length && (
            <Button
              ref={create}
              type="button"
              className="h-auto min-h-11 max-w-full py-1 whitespace-normal sm:min-h-8"
              onClick={(event) => open({ kind: "new" }, event.currentTarget)}
            >
              <RiAddLine aria-hidden="true" />
              {t("tunnelAction.new")}
            </Button>
          )}
        </div>
      </div>
      {accountId &&
        (data.isLoading ? (
          <Skeleton aria-busy="true" className="h-32" />
        ) : data.error ? (
          <Problem
            error={data.error}
            retry={() => void refresh()}
            busy={refreshing}
          />
        ) : !data.data?.tunnels.length ? (
          <div className="flex flex-col items-center rounded-xl bg-panel-inset px-5 py-8 text-center">
            <h3 className="font-medium">{t("noTunnels")}</h3>
            <p className="mt-1 max-w-md text-sm text-pretty text-muted-foreground">
              {t("noTunnelsHint")}
            </p>
            <div className="mt-4 flex max-w-full flex-wrap justify-center gap-2">
              <Button asChild variant="outline" className="max-sm:min-h-11">
                <Link to="/orgs/$orgSlug/apps" params={{ orgSlug: org }}>
                  {t("openApps")}
                </Link>
              </Button>
              <Button
                ref={create}
                type="button"
                className="h-auto min-h-11 max-w-full py-1 whitespace-normal sm:min-h-8"
                onClick={(event) => open({ kind: "new" }, event.currentTarget)}
              >
                <RiAddLine aria-hidden="true" />
                {t("tunnelAction.new")}
              </Button>
            </div>
          </div>
        ) : (
          <div className="space-y-2">
            {data.data.tunnels.map((tunnel) => (
              <TunnelRow
                key={tunnel.id}
                org={org}
                tunnel={tunnel}
                open={open}
              />
            ))}
          </div>
        ))}
      {accountId && !!data.data?.foreign.length && (
        <ForeignTunnels
          tunnels={data.data.foreign}
          dashboardUrl={dashboardUrl}
        />
      )}
      <div className="flex flex-wrap items-center justify-end gap-x-4 gap-y-2">
        <p className="min-w-0 flex-1 basis-64 text-[13px] leading-5 text-pretty text-muted-foreground">
          {t("tunnelPanel.tokenHint")}
        </p>
        <Button
          type="button"
          variant={accountId ? "ghost" : "outline"}
          className="h-auto min-h-11 max-w-full py-1 whitespace-normal sm:min-h-8"
          onClick={(event) => open({ kind: "manual" }, event.currentTarget)}
        >
          {t("manual")}
        </Button>
      </div>
      {serviceId && <InstallationLink org={org} serviceId={serviceId} />}
      {action && (
        <TunnelDialog
          action={action}
          org={org}
          accountId={accountId}
          zones={zones}
          apps={data.data?.applications ?? []}
          onInstalled={setServiceId}
          returnFocus={opener}
          close={() => {
            if (!opener.current?.isConnected) opener.current = create.current
            setAction(null)
          }}
        />
      )}
    </ShellPanel>
  )
}
