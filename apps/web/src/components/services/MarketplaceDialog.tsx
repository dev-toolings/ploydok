// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { Link, useRouter } from "@tanstack/react-router"
import {
  RiAlertLine,
  RiExternalLinkLine,
  RiFileCopyLine,
  RiSearchLine,
  RiShapesLine,
} from "@remixicon/react"
import { Button } from "@workspace/ui/components/button"
import { Input } from "@workspace/ui/components/input"
import { useTranslation } from "react-i18next"
import { CLOUDFLARED_VERSION, formatTemplateVersion } from "@ploydok/shared"
import { copyToClipboard, notifyCopyFailed } from "../../lib/clipboard"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../i18n/dialog"
import { ScrollToTop } from "../layout/ScrollToTop"
import { useCurrentOrganization } from "../../lib/organizations"
import { useInstallService } from "../../lib/services"
import { usePendingAction } from "../../lib/hooks/use-pending-action"
import { useDebounce } from "../../lib/hooks/use-debounce"
import {
  useMarketplaceCatalog,
  useMarketplaceTemplateFiles,
} from "../../lib/marketplace"
import { ComposeCode } from "./ComposeCode"
import { InstallDialog } from "./InstallDialog"
import type { MarketplaceTemplate } from "../../lib/marketplace"

interface MarketplaceDialogProps {
  open: boolean
  onClose: () => void
  applicationProjectId?: string
  applicationEnvironmentId?: string
}

/** Full template catalog, shown over the services page. */
export function MarketplaceDialog({
  open,
  onClose,
  applicationProjectId,
  applicationEnvironmentId,
}: MarketplaceDialogProps): React.JSX.Element {
  return (
    <Dialog open={open} onOpenChange={(next) => (!next ? onClose() : null)}>
      <DialogContent className="flex h-[calc(100dvh-2rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-[calc(100%-2rem)] md:h-[75dvh] md:max-w-[75vw]">
        <MarketplaceCatalog
          applicationProjectId={applicationProjectId}
          applicationEnvironmentId={applicationEnvironmentId}
        />
      </DialogContent>
    </Dialog>
  )
}

// Mounted only while the dialog is open: the catalog is not fetched before
// that, and the search starts empty each time.
function MarketplaceCatalog({
  applicationProjectId,
  applicationEnvironmentId,
}: Pick<
  MarketplaceDialogProps,
  "applicationProjectId" | "applicationEnvironmentId"
>): React.JSX.Element {
  const { t } = useTranslation("services")
  const [query, setQuery] = React.useState("")
  const debouncedQuery = useDebounce(query.trim(), 250)
  const [activeId, setActiveId] = React.useState<string | null>(null)

  const {
    data,
    isLoading,
    error,
    hasNextPage,
    isFetchingNextPage,
    fetchNextPage,
  } = useMarketplaceCatalog(debouncedQuery)

  const templates = React.useMemo(
    () => data?.pages.flatMap((page) => page.templates) ?? [],
    [data]
  )
  const total = data?.pages[0]?.total ?? 0
  // Any page served from a degraded cache makes the whole list untrustworthy,
  // not just the page that happened to hit upstream while it was down.
  const stale = data?.pages.some((page) => page.stale) ?? false

  const scrollRef = React.useRef<HTMLDivElement | null>(null)
  const sentinelRef = React.useRef<HTMLDivElement | null>(null)

  // `templates.length` is in the deps on purpose: once a page lands the
  // sentinel may still sit inside the scroll area, and IntersectionObserver only
  // notifies on a *change* of intersection. Re-observing re-evaluates it and
  // chains to the next page instead of stalling.
  React.useEffect(() => {
    const node = sentinelRef.current
    if (!node || !hasNextPage || isFetchingNextPage) return
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) void fetchNextPage()
      },
      { root: scrollRef.current, rootMargin: "400px" }
    )
    observer.observe(node)
    return () => observer.disconnect()
  }, [hasNextPage, isFetchingNextPage, fetchNextPage, templates.length])

  const activeTemplate = activeId
    ? (templates.find((tpl) => tpl.id === activeId) ?? null)
    : null

  return (
    <>
      <DialogHeader className="shrink-0 gap-3 border-b border-border p-4 md:flex-row md:items-end md:justify-between md:pr-12">
        <div className="min-w-0 space-y-2 pr-8 md:pr-0">
          <DialogTitle>{t("marketplace.title")}</DialogTitle>
          <DialogDescription>{t("marketplace.description")}</DialogDescription>
        </div>
        <div className="relative w-full shrink-0 md:w-64">
          <RiSearchLine className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t("marketplace.search")}
            className="pl-9"
            aria-label={t("marketplace.searchTemplate")}
          />
        </div>
      </DialogHeader>

      <div
        ref={scrollRef}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain bg-panel p-4"
      >
        <div className="@container">
          <p className="mb-4 text-[13px] leading-[18px] text-muted-foreground">
            {t("marketplace.catalogHint")}
          </p>
          {stale ? (
            <p className="mb-3 flex items-center gap-2 rounded-md border border-amber-500/30 bg-warn-100 px-3 py-2 text-xs text-warn-700 dark:bg-[#432004]/60 dark:text-[#fdc700]">
              <RiAlertLine className="size-4 shrink-0" />
              {t("marketplace.unreachable")}
            </p>
          ) : null}

          {isLoading ? (
            <CatalogSkeleton />
          ) : error ? (
            <p
              role="alert"
              className="rounded-md border border-destructive/30 bg-neg-100 px-4 py-3 text-sm text-neg-700 dark:bg-[#4d0218]/60 dark:text-[#ff637e]"
            >
              {t("marketplace.loadFailed", { message: error.message })}
            </p>
          ) : templates.length === 0 ? (
            <EmptyState query={debouncedQuery} />
          ) : (
            <>
              <div className="grid gap-3 @lg:grid-cols-2 @3xl:grid-cols-3 @5xl:grid-cols-4">
                {templates.map((tpl) => (
                  <TemplateCard
                    key={tpl.id}
                    template={tpl}
                    onOpen={() => setActiveId(tpl.id)}
                  />
                ))}
              </div>
              <div
                ref={sentinelRef}
                className="flex flex-col items-center justify-center gap-2 py-6 text-xs text-muted-foreground"
                aria-live="polite"
              >
                {isFetchingNextPage ? (
                  <span className="flex items-center gap-2">
                    <span className="size-3 animate-spin rounded-full border-2 border-muted-foreground/30 border-t-muted-foreground" />
                    {t("marketplace.loadingCount", {
                      count: templates.length,
                      total,
                    })}
                  </span>
                ) : hasNextPage ? (
                  // Fallback when IntersectionObserver never fires (no JS scroll,
                  // keyboard-only navigation, reduced-motion browsers).
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => void fetchNextPage()}
                  >
                    {t("marketplace.loadMore", {
                      count: templates.length,
                      total,
                    })}
                  </Button>
                ) : (
                  t("marketplace.total", { count: total })
                )}
              </div>
            </>
          )}
        </div>
        {/* Outside the @container, which would capture its fixed position. */}
        <ScrollToTop />
      </div>

      <TemplateDialog
        template={activeTemplate}
        onClose={() => setActiveId(null)}
        applicationProjectId={applicationProjectId}
        applicationEnvironmentId={applicationEnvironmentId}
      />
    </>
  )
}

interface TemplateCardProps {
  template: MarketplaceTemplate
  onOpen: () => void
}

function TemplateCard({
  template,
  onOpen,
}: TemplateCardProps): React.JSX.Element {
  return (
    <button
      type="button"
      onClick={onOpen}
      className="group flex h-full cursor-pointer flex-col gap-3 rounded-[10px] bg-panel-inset p-4 text-left shadow-[0_1px_1px_0_#0000000d] transition-colors outline-none hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-ring dark:shadow-[0_1px_1px_0_#00000024]"
    >
      <div className="flex items-center gap-3">
        <div className="flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-md bg-muted">
          {template.logoUrl ? (
            <img
              src={template.logoUrl}
              alt=""
              className="size-10 object-contain"
              loading="lazy"
              onError={(event) => {
                event.currentTarget.style.display = "none"
              }}
            />
          ) : (
            <RiShapesLine className="size-5 text-muted-foreground" />
          )}
        </div>
        <div className="min-w-0">
          <p className="truncate text-sm font-medium">{template.name}</p>
          <p className="truncate text-xs text-muted-foreground">
            {formatTemplateVersion(
              template.id === "cloudflared"
                ? CLOUDFLARED_VERSION
                : template.version
            )}
          </p>
        </div>
      </div>
      <p className="line-clamp-2 text-xs text-muted-foreground">
        {template.description}
      </p>
      {template.tags.length ? (
        <div className="mt-auto flex flex-wrap gap-1">
          {template.tags.slice(0, 3).map((tag) => (
            <span
              key={tag}
              className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground"
            >
              {tag}
            </span>
          ))}
        </div>
      ) : null}
    </button>
  )
}

function CatalogSkeleton(): React.JSX.Element {
  return (
    <div className="grid gap-3 @lg:grid-cols-2 @3xl:grid-cols-3 @5xl:grid-cols-4">
      {Array.from({ length: 8 }).map((_, idx) => (
        <div
          key={idx}
          className="flex h-32 flex-col gap-3 rounded-[10px] bg-panel-inset p-4 shadow-[0_1px_1px_0_#0000000d] dark:shadow-[0_1px_1px_0_#00000024]"
        >
          <div className="flex items-center gap-3">
            <span className="size-10 shrink-0 skeleton-surface rounded-md" />
            <div className="flex-1 space-y-2">
              <span className="block h-3 w-24 skeleton-surface rounded" />
              <span className="block h-2 w-12 skeleton-surface rounded" />
            </div>
          </div>
          <span className="block h-2 w-full skeleton-surface rounded" />
          <span className="block h-2 w-3/4 skeleton-surface rounded" />
        </div>
      ))}
    </div>
  )
}

function EmptyState({ query }: { query: string }): React.JSX.Element {
  const { t } = useTranslation("services")
  return (
    <div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-panel-border bg-panel-inset px-6 py-12 text-center">
      <RiShapesLine className="size-6 text-muted-foreground" />
      <p className="text-sm font-medium">{t("marketplace.empty")}</p>
      <p className="text-xs text-muted-foreground">
        {query
          ? t("marketplace.noMatch", { query })
          : t("marketplace.emptyCatalog")}
      </p>
    </div>
  )
}

interface TemplateDialogProps {
  template: MarketplaceTemplate | null
  onClose: () => void
  applicationProjectId?: string
  applicationEnvironmentId?: string
}

function TemplateDialog({
  template,
  onClose,
  applicationProjectId,
  applicationEnvironmentId,
}: TemplateDialogProps): React.JSX.Element {
  const { t } = useTranslation("services")
  const router = useRouter()
  const organization = useCurrentOrganization()
  const { data, isLoading, error } = useMarketplaceTemplateFiles(
    template?.id ?? null
  )
  const [copied, setCopied] = React.useState(false)
  const [confirmOpen, setConfirmOpen] = React.useState(false)
  const installService = useInstallService()

  React.useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(false), 1500)
    return () => window.clearTimeout(timer)
  }, [copied])

  const handleCopy = async (): Promise<void> => {
    if (!data?.dockerCompose) return
    try {
      await copyToClipboard(data.dockerCompose)
      setCopied(true)
    } catch {
      notifyCopyFailed()
    }
  }

  const install = usePendingAction(
    async (
      selectedProjectId?: string,
      selectedEnvironmentId?: string
    ): Promise<void> => {
      if (!template || !data?.dockerCompose || !organization) return
      const result = await installService.mutateAsync({
        projectId: organization.id,
        applicationProjectId: selectedProjectId,
        applicationEnvironmentId: selectedEnvironmentId,
        templateId: template.id,
        templateVersion: template.version,
        name: template.name,
        compose: data.dockerCompose,
        templateToml: data.templateToml,
      })
      await router.navigate({
        to: "/orgs/$orgSlug/services/$id",
        params: { orgSlug: organization.slug, id: result.service.id },
      })
    },
    { keepPendingOnSuccess: true }
  )

  return (
    <>
      <Dialog
        open={Boolean(template)}
        onOpenChange={(open) => (!open ? onClose() : null)}
      >
        <DialogContent className="max-h-[calc(100dvh-2rem)] grid-cols-[minmax(0,1fr)] overflow-y-auto sm:max-w-3xl">
          {template ? (
            <>
              <DialogHeader>
                <DialogTitle className="flex items-center gap-2">
                  {template.name}
                  <span className="text-xs font-normal text-muted-foreground">
                    {formatTemplateVersion(
                      template.id === "cloudflared"
                        ? CLOUDFLARED_VERSION
                        : template.version
                    )}
                  </span>
                </DialogTitle>
                <DialogDescription>{template.description}</DialogDescription>
              </DialogHeader>

              <div className="flex flex-wrap gap-2 text-xs">
                {template.tags.map((tag) => (
                  <span
                    key={tag}
                    className="rounded bg-muted px-2 py-0.5 text-muted-foreground"
                  >
                    {tag}
                  </span>
                ))}
              </div>

              {(template.id === "cloudflared" || data?.blockedBy) && (
                <p
                  className="rounded-lg bg-panel-inset p-3 text-sm text-muted-foreground"
                  role="status"
                >
                  {t(
                    template.id === "cloudflared"
                      ? "cloudflare:nativeTemplate"
                      : "cloudflare:" + data?.blockedBy
                  )}
                </p>
              )}
              <div className="flex min-h-[12rem] flex-col gap-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-muted-foreground">
                    docker-compose.yml
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => void handleCopy()}
                    disabled={!data?.dockerCompose}
                  >
                    <RiFileCopyLine className="size-4" />
                    {copied ? t("marketplace.copied") : t("marketplace.copy")}
                  </Button>
                </div>
                {isLoading ? (
                  <div className="h-40 skeleton-surface rounded-md" />
                ) : error ? (
                  <p
                    role="alert"
                    className="rounded-md border border-destructive/30 bg-neg-100 px-3 py-2 text-xs text-neg-700 dark:bg-[#4d0218]/60 dark:text-[#ff637e]"
                  >
                    {t("marketplace.filesFailed", { message: error.message })}
                  </p>
                ) : (
                  <ComposeCode
                    source={data?.dockerCompose ?? ""}
                    label="docker-compose.yml"
                    className="max-h-80 bg-muted shadow-none"
                  />
                )}
              </div>

              <DialogFooter className="flex-wrap gap-2 sm:justify-between">
                <div className="flex flex-wrap gap-2">
                  {template.links.github ? (
                    <a
                      href={template.links.github}
                      target="_blank"
                      rel="noreferrer noopener"
                      className="inline-flex h-8 items-center gap-1 rounded-md border border-border px-3 text-xs hover:bg-accent"
                    >
                      <RiExternalLinkLine className="size-3.5" />
                      GitHub
                    </a>
                  ) : null}
                  {template.links.website ? (
                    <a
                      href={template.links.website}
                      target="_blank"
                      rel="noreferrer noopener"
                      className="inline-flex h-8 items-center gap-1 rounded-md border border-border px-3 text-xs hover:bg-accent"
                    >
                      <RiExternalLinkLine className="size-3.5" />
                      Site
                    </a>
                  ) : null}
                  {template.links.docs ? (
                    <a
                      href={template.links.docs}
                      target="_blank"
                      rel="noreferrer noopener"
                      className="inline-flex h-8 items-center gap-1 rounded-md border border-border px-3 text-xs hover:bg-accent"
                    >
                      <RiExternalLinkLine className="size-3.5" />
                      Docs
                    </a>
                  ) : null}
                </div>
                <div className="flex gap-2">
                  <Button type="button" variant="outline" onClick={onClose}>
                    {t("common:close")}
                  </Button>
                  {organization &&
                  (template.id === "cloudflared" ||
                    ((template.id === "cloudflare-ddns" ||
                      template.id === "dockroute") &&
                      data?.blockedBy)) ? (
                    <Button asChild>
                      <Link
                        to="/orgs/$orgSlug/cloudflare"
                        params={{ orgSlug: organization.slug }}
                        search={{
                          tab:
                            template.id === "cloudflare-ddns"
                              ? "dns"
                              : "tunnels",
                        }}
                      >
                        {t("cloudflare:openIntegration")}
                      </Link>
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      onClick={() => setConfirmOpen(true)}
                      loading={install.pending}
                      disabled={
                        !data?.dockerCompose ||
                        !organization ||
                        !!data.blockedBy
                      }
                    >
                      {install.pending
                        ? t("install.installing")
                        : t("install.submit")}
                    </Button>
                  )}
                </div>
              </DialogFooter>
            </>
          ) : null}
        </DialogContent>
      </Dialog>

      {template && organization && data?.dockerCompose && confirmOpen ? (
        <InstallDialog
          open={confirmOpen}
          organizationId={organization.id}
          initialApplicationProjectId={applicationProjectId}
          initialApplicationEnvironmentId={applicationEnvironmentId}
          templateName={template.name}
          templateVersion={template.version}
          isPending={install.pending}
          onConfirm={(projectId, environmentId) => {
            // The mutation already reports API errors in a toast.
            void install.run(projectId, environmentId).catch(() => undefined)
          }}
          onCancel={() => setConfirmOpen(false)}
        />
      ) : null}
    </>
  )
}
