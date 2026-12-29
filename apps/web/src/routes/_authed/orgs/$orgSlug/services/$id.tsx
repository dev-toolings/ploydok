// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { createFileRoute, useRouter } from "@tanstack/react-router"
import {
  RiCheckLine,
  RiDeleteBin2Line,
  RiEyeLine,
  RiEyeOffLine,
  RiFileCopyLine,
  RiPlayLine,
  RiStopLine,
} from "@remixicon/react"
import { Button } from "@workspace/ui/components/button"
import { Input } from "@workspace/ui/components/input"
import { formatTemplateVersion } from "@ploydok/shared"
import { useTranslation } from "react-i18next"
import { createPageHead } from "../../../../../lib/page-metadata"
import { copyToClipboard, notifyCopyFailed } from "../../../../../lib/clipboard"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../../../../components/i18n/dialog"
import {
  ShellPage,
  ShellPanel,
} from "../../../../../components/layout/AppShell"
import { ComposeCode } from "../../../../../components/services/ComposeCode"
import { UpdateServiceButton } from "../../../../../components/services/UpdateServiceButton"
import { ServiceStatusBadge } from "../../../../../components/services/ServiceStatusBadge"
import {
  useDeleteService,
  useRevealServiceSecrets,
  useService,
  useStartService,
  useStopService,
} from "../../../../../lib/services"
import { LogViewer } from "../../../../../components/apps/BuildLogViewer"
import { TILE } from "../../../../../components/monitoring/surface"
import { useCurrentOrganization } from "../../../../../lib/organizations"

export const Route = createFileRoute("/_authed/orgs/$orgSlug/services/$id")({
  head: createPageHead("service"),
  component: ServiceDetailPage,
})

function ServiceDetailPage(): React.JSX.Element {
  const { t } = useTranslation("services")
  const { id } = Route.useParams()
  const organization = useCurrentOrganization()
  const { data: service, isLoading, error } = useService(id)
  const [deleteOpen, setDeleteOpen] = React.useState(false)

  if (isLoading) {
    return (
      <ShellPage
        title={t("title")}
        eyebrow={organization?.name ?? t("workspace:eyebrow")}
      >
        <div className="space-y-4" aria-busy="true" aria-label={t("loading")}>
          <div className="h-8 w-48 skeleton-surface rounded" />
          <div className="h-40 skeleton-surface rounded-lg" />
        </div>
      </ShellPage>
    )
  }

  if (error || !service) {
    return (
      <ShellPage
        title={t("title")}
        eyebrow={organization?.name ?? t("workspace:eyebrow")}
      >
        <p
          role="alert"
          className="rounded-md border border-destructive/30 bg-neg-100 dark:bg-[#4d0218]/60 px-4 py-3 text-sm text-neg-700 dark:text-[#ff637e]"
        >
          {t("loadFailed")}
        </p>
      </ShellPage>
    )
  }

  const isRunning = service.status === "running"
  const isStopped = service.status === "stopped" || service.status === "failed"

  return (
    <ShellPage
      title={service.name}
      eyebrow={organization?.name ?? t("workspace:eyebrow")}
      actions={
        <div className="flex flex-wrap items-center gap-2">
          {isStopped ? <StartButton id={id} /> : null}
          {isRunning ? <StopButton id={id} /> : null}
          {isRunning || isStopped ? <UpdateServiceButton id={id} /> : null}
          <Button
            type="button"
            size="sm"
            variant="destructive"
            onClick={() => setDeleteOpen(true)}
          >
            <RiDeleteBin2Line className="size-4" />
            {t("delete")}
          </Button>
        </div>
      }
    >
      {/* On wide screens the logs take the height left, without a page scroll. */}
      <div className="lg:relative lg:min-h-[32rem] lg:flex-1">
        <div className="grid gap-4 lg:absolute lg:inset-0 lg:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)] lg:grid-rows-[minmax(0,1fr)]">
          <div className="flex min-h-0 min-w-0 flex-col gap-4">
            <ServiceHeaderPanel service={service} />
            <LogsPanel id={id} name={service.name} status={service.status} />
          </div>
          <div className="min-h-0 min-w-0 space-y-4 lg:overflow-y-auto lg:rounded-2xl">
            <GeneratedEnvPanel
              key={id}
              id={id}
              env={service.generated_env}
              // The API never discloses the token of the Cloudflare connector.
              canReveal={service.template_id !== "cloudflared"}
            />
            <ComposePanel compose={service.compose_raw} />
          </div>
        </div>
      </div>

      <DeleteDialog
        open={deleteOpen}
        serviceName={service.name}
        serviceId={id}
        onClose={() => setDeleteOpen(false)}
      />
    </ShellPage>
  )
}

function StartButton({ id }: { id: string }): React.JSX.Element {
  const { t } = useTranslation("services")
  const start = useStartService()
  return (
    <Button
      type="button"
      size="sm"
      variant="outline"
      onClick={() => start.mutate(id)}
      loading={start.isPending}
    >
      <RiPlayLine className="size-4" />
      {t("start")}
    </Button>
  )
}

function StopButton({ id }: { id: string }): React.JSX.Element {
  const { t } = useTranslation("services")
  const stop = useStopService()
  return (
    <Button
      type="button"
      size="sm"
      variant="outline"
      onClick={() => stop.mutate(id)}
      loading={stop.isPending}
    >
      <RiStopLine className="size-4" />
      {t("stop")}
    </Button>
  )
}

function ServiceHeaderPanel({
  service,
}: {
  service: {
    name: string
    status: string | null
    domain: string | null
    publicUrl: string | null
    template_id: string
    template_version: string | null
  }
}): React.JSX.Element {
  const { t } = useTranslation("services")
  return (
    <ShellPanel
      title={t("details")}
      action={<ServiceStatusBadge status={service.status as never} />}
    >
      <dl className="grid gap-2 sm:grid-cols-2 xl:grid-cols-[1fr_1fr_2fr]">
        <DetailTile label={t("template")}>{service.template_id}</DetailTile>
        {service.template_version ? (
          <DetailTile label={t("version")}>
            {formatTemplateVersion(service.template_version)}
          </DetailTile>
        ) : null}
        {service.domain ? (
          <DetailTile label={t("domain")} className="sm:col-span-2 xl:col-span-1">
            <a
              href={service.publicUrl ?? undefined}
              target="_blank"
              rel="noreferrer noopener"
              className="text-primary hover:underline"
            >
              {service.domain}
            </a>
          </DetailTile>
        ) : null}
      </dl>
    </ShellPanel>
  )
}

function DetailTile({
  label,
  className,
  children,
}: {
  label: string
  className?: string
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <div className={`${TILE} gap-1 ${className ?? ""}`}>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-sm font-medium break-words text-foreground">
        {children}
      </dd>
    </div>
  )
}

function LogsPanel({
  id,
  name,
  status,
}: {
  id: string
  name: string
  status: string | null
}): React.JSX.Element {
  const { t } = useTranslation("services")
  // The stream gives up when no container exists, so open it once there is one.
  if (status !== "running" && status !== "failed") {
    return (
      <ShellPanel title={t("logs")}>
        <p role="status" className={`${TILE} text-sm text-muted-foreground`}>
          {status === "stopped" ? t("logsStopped") : t("logsPending")}
        </p>
      </ShellPanel>
    )
  }
  return (
    <LogViewer
      key={status}
      source={{ kind: "service", resourceId: id }}
      resourceName={name}
      fillHeight
      className="max-h-[70vh] rounded-2xl border-0 lg:max-h-none lg:flex-1"
    />
  )
}

function ComposePanel({ compose }: { compose: string }): React.JSX.Element {
  const { t } = useTranslation("services")
  return (
    <ShellPanel title={t("compose")} description={t("composeHint")}>
      <ComposeCode
        source={compose}
        label={t("compose")}
        className="max-h-96 lg:max-h-none"
      />
    </ShellPanel>
  )
}

function GeneratedEnvPanel({
  id,
  env,
  canReveal,
}: {
  id: string
  env: Record<string, string>
  canReveal: boolean
}): React.JSX.Element {
  const { t } = useTranslation("services")
  const keys = Object.keys(env)
  const reveal = useRevealServiceSecrets(id)
  const [secrets, setSecrets] = React.useState<Record<string, string>>({})
  const [shown, setShown] = React.useState<Set<string>>(new Set())
  const [pending, setPending] = React.useState<string | null>(null)
  const [copied, setCopied] = React.useState<string | null>(null)

  // The page only receives masked values: ask for the real ones on demand.
  const load = async (action: string, key: string): Promise<string | null> => {
    if (key in secrets) return secrets[key]!
    setPending(action)
    try {
      const values = await reveal.mutateAsync()
      setSecrets(values)
      return values[key] ?? null
    } catch {
      // The mutation reports its own failure.
      return null
    } finally {
      setPending(null)
    }
  }

  const toggle = async (key: string): Promise<void> => {
    if (!shown.has(key) && (await load(`show:${key}`, key)) === null) return
    setShown((previous) => {
      const next = new Set(previous)
      if (!next.delete(key)) next.add(key)
      return next
    })
  }

  const copy = async (key: string): Promise<void> => {
    const value = await load(`copy:${key}`, key)
    if (value === null) return
    try {
      await copyToClipboard(value)
      setCopied(key)
      window.setTimeout(() => setCopied(null), 1500)
    } catch {
      notifyCopyFailed()
    }
  }

  return (
    <ShellPanel title={t("generatedVars")} description={t("generatedHint")}>
      {keys.length === 0 ? (
        <p className={`${TILE} text-sm text-muted-foreground`}>
          {t("noGenerated")}
        </p>
      ) : (
        <ul className="space-y-2">
          {keys.map((key) => {
            const visible = shown.has(key)
            // "master_key:base64:32" is a variable followed by its generator.
            const variable = key.split(":")[0]!
            const name =
              keys.filter((other) => other.split(":")[0] === variable).length > 1
                ? key
                : variable
            return (
              <li key={key} className={`${TILE} flex-row items-center gap-2`}>
                <div className="min-w-0 flex-1 space-y-0.5 font-mono text-xs">
                  <p className="truncate font-medium text-foreground" title={key}>
                    {name}
                  </p>
                  <p
                    className={`text-muted-foreground ${visible ? "break-all" : "truncate"}`}
                  >
                    {visible ? secrets[key] : "••••••••"}
                  </p>
                </div>
                {canReveal ? (
                  <>
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost"
                      onClick={() => void toggle(key)}
                      loading={pending === `show:${key}`}
                      aria-pressed={visible}
                      aria-label={t(visible ? "hideValue" : "revealValue", {
                        name,
                      })}
                    >
                      {visible ? <RiEyeOffLine /> : <RiEyeLine />}
                    </Button>
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost"
                      onClick={() => void copy(key)}
                      loading={pending === `copy:${key}`}
                      aria-label={t("copyValue", { name })}
                    >
                      {copied === key ? <RiCheckLine /> : <RiFileCopyLine />}
                    </Button>
                  </>
                ) : null}
              </li>
            )
          })}
        </ul>
      )}
      <p role="status" className="sr-only">
        {copied ? t("copied") : ""}
      </p>
    </ShellPanel>
  )
}

function DeleteDialog({
  open,
  serviceName,
  serviceId,
  onClose,
}: {
  open: boolean
  serviceName: string
  serviceId: string
  onClose: () => void
}): React.JSX.Element {
  const { t } = useTranslation("services")
  const router = useRouter()
  const { orgSlug } = Route.useParams()
  const deleteService = useDeleteService()
  const [confirm, setConfirm] = React.useState("")
  const expected = `delete ${serviceName}`

  const handleDelete = async (): Promise<void> => {
    await deleteService.mutateAsync({ id: serviceId, name: serviceName })
    onClose()
    await router.navigate({
      to: "/orgs/$orgSlug/services",
      params: { orgSlug },
    })
  }

  return (
    <Dialog open={open} onOpenChange={(o) => (!o ? onClose() : undefined)}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t("deleteTitle", { name: serviceName })}</DialogTitle>
          <DialogDescription>{t("deleteBody", { expected })}</DialogDescription>
        </DialogHeader>
        <Input
          value={confirm}
          onChange={(e) => setConfirm(e.target.value)}
          placeholder={expected}
          className="font-mono text-sm"
        />
        <DialogFooter className="gap-2">
          <Button
            type="button"
            variant="outline"
            onClick={onClose}
            disabled={deleteService.isPending}
          >
            {t("common:cancel")}
          </Button>
          <Button
            type="button"
            variant="destructive"
            onClick={() => void handleDelete()}
            loading={deleteService.isPending}
            disabled={confirm !== expected}
          >
            {deleteService.isPending ? t("deleting") : t("delete")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
