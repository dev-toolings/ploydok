// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { createFileRoute } from "@tanstack/react-router"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  RiDeleteBin6Line,
  RiEraserLine,
  RiErrorWarningLine,
  RiHardDriveLine,
  RiLoader4Line,
  RiRefreshLine,
} from "@remixicon/react"
import { toast } from "sonner"
import { useTranslation } from "react-i18next"
import { Button } from "@workspace/ui/components/button"
import { Badge } from "@workspace/ui/components/badge"
import { cn } from "@workspace/ui/lib/utils"
import { createPageHead } from "../../../../lib/page-metadata"
import {
  cleanupDocker,
  getDiskJob,
  getDiskJobs,
  getDiskUsage,
  pruneBuildCache,
  pruneImages,
} from "../../../../lib/disk"
import { notifyMutationError } from "../../../../lib/second-factor-toast"
import {
  DiskInsightsPanel,
  formatDiskBytes as formatBytes,
  reclaimedBytes,
  useDiskInsights,
} from "../../../../components/monitoring/DiskInsightsPanel"
import { DiskSharesCard } from "../../../../components/monitoring/DiskSharesCard"
import { DockerCleanupDialog } from "../../../../components/monitoring/DockerCleanupDialog"
import { ALERT, CARD, TILE } from "../../../../components/monitoring/surface"
import { ShellPage } from "../../../../components/layout/AppShell"
import { useDateFormat } from "../../../../lib/time-zone"
import type { ApiError } from "../../../../lib/api"
import type {
  DiskJobStatus,
  DiskUsageCategoryKind,
  DiskUsageResponse,
} from "@ploydok/shared"

export const Route = createFileRoute("/_authed/orgs/$orgSlug/disk")({
  head: createPageHead("disk"),
  component: AdminDiskPage,
})

const DISK_USAGE_QUERY_KEY = ["admin", "disk", "usage"] as const

const CATEGORY_KEYS: Record<
  DiskUsageCategoryKind,
  | "adminDisk.images"
  | "adminDisk.containers"
  | "adminDisk.volumes"
  | "adminDisk.buildCache"
> = {
  images: "adminDisk.images",
  containers: "adminDisk.containers",
  volumes: "adminDisk.volumes",
  build_cache: "adminDisk.buildCache",
}

const JOB_LABEL_KEYS = {
  "gc.images": "adminDisk.reclaimLabel",
  "gc.buildcache": "adminDisk.pruneLabel",
  "gc.docker": "adminDisk.cleanupLabel",
  "gc.registry": "adminDisk.registryLabel",
} as const

const JOB_STATUS = {
  pending: { key: "adminDisk.status.pending", variant: "secondary" },
  running: { key: "adminDisk.status.running", variant: "secondary" },
  succeeded: { key: "adminDisk.status.succeeded", variant: "success" },
  failed: { key: "adminDisk.status.failed", variant: "destructive" },
  cancelled: { key: "adminDisk.status.cancelled", variant: "warning" },
} as const

const TRACK =
  "w-full overflow-hidden rounded-full bg-[#ebebeb] dark:bg-neutral-800"

function diskBarTone(pct: number): string {
  if (pct >= 90) return "bg-neg-600"
  if (pct >= 75) return "bg-warn-600"
  return "bg-viz-400"
}

/** What a succeeded cleanup job still left in place. */
function cleanupShortfall(job: DiskJobStatus): {
  buildsActive: boolean
  skipped: number
  registrySkipped: boolean
} {
  const result = job.result
  if (!result || !("docker" in result))
    return { buildsActive: false, skipped: 0, registrySkipped: false }
  return {
    buildsActive: result.activeBuildAppsSkipped > 0,
    skipped: Number(result.docker["skippedCount"] ?? 0),
    registrySkipped: result.registry?.["status"] === "skipped",
  }
}

function AdminDiskPage(): React.JSX.Element {
  const { t } = useTranslation("monitoring")
  const dateFormat = useDateFormat()
  const qc = useQueryClient()
  const [refreshRequested, setRefreshRequested] = React.useState(false)
  const [activeJob, setActiveJob] = React.useState<{
    id: string
    label: string
  } | null>(null)
  const { data, isLoading, error } = useQuery<DiskUsageResponse, ApiError>({
    queryKey: DISK_USAGE_QUERY_KEY,
    queryFn: () => getDiskUsage(),
    // Matches the API-side cache window; a shorter one would just re-serve the
    // same cached breakdown. While the API reports `stale`, poll until the
    // background refresh lands.
    staleTime: 60_000,
    refetchInterval: (query) => (query.state.data?.stale ? 1_000 : false),
  })

  // Forced refresh makes the API re-run `docker system df` instead of
  // answering from cache. Used by the Refresh button and after a prune, where
  // the cached numbers still describe the pre-prune host.
  const refreshMutation = useMutation({
    mutationFn: () => getDiskUsage(true),
    onSuccess: (fresh: DiskUsageResponse) => {
      setRefreshRequested(fresh.stale)
      qc.setQueryData(DISK_USAGE_QUERY_KEY, fresh)
    },
    onError: (err: unknown) => {
      setRefreshRequested(false)
      notifyMutationError(err, t("adminDisk.refreshFailed"))
    },
  })

  // The API answers a forced refresh immediately with the previous numbers and
  // runs the walk behind it, so the button has to stay pending until `stale`
  // clears. Background polling does not spin the button.
  const isRefreshing =
    refreshMutation.isPending || (refreshRequested && data?.stale === true)

  React.useEffect(() => {
    if (data && !data.stale && !refreshMutation.isPending)
      setRefreshRequested(false)
  }, [data, refreshMutation.isPending])

  const { data: job, error: jobError } = useQuery<DiskJobStatus, ApiError>({
    queryKey: ["admin", "disk", "job", activeJob?.id],
    queryFn: () => getDiskJob(activeJob!.id),
    enabled: activeJob !== null,
    refetchInterval: (query) => {
      const status = query.state.data?.status
      return status === "pending" || status === "running" ? 1_000 : false
    },
  })
  const { data: history = [], isLoading: historyLoading } = useQuery<
    Array<DiskJobStatus>,
    ApiError
  >({
    queryKey: ["admin", "disk", "jobs"],
    queryFn: getDiskJobs,
    refetchInterval: 10_000,
  })

  React.useEffect(() => {
    if (!activeJob) return
    if (jobError) {
      toast.error(
        jobError.message ||
          t("adminDisk.trackFailed", { label: activeJob.label })
      )
      setActiveJob(null)
      return
    }
    if (!job) return
    if (job.status === "succeeded") {
      const gain = reclaimedBytes(job)
      const reclaimed =
        gain !== null
          ? t("adminDisk.reclaimed", { bytes: formatBytes(gain) })
          : ""
      const { buildsActive, skipped, registrySkipped } = cleanupShortfall(job)
      if (buildsActive) {
        toast.warning(t("adminDisk.cleanupBuildsActive"))
      } else {
        toast.success(
          `${t("adminDisk.complete", { label: activeJob.label })}${reclaimed}`
        )
        if (skipped > 0)
          toast.warning(t("adminDisk.cleanupSkipped", { count: skipped }))
        if (registrySkipped) toast.warning(t("adminDisk.registrySkipped"))
      }
      refreshMutation.mutate()
      setActiveJob(null)
    } else if (job.status === "failed" || job.status === "cancelled") {
      toast.error(
        job.errorMessage ?? t("adminDisk.failed", { label: activeJob.label })
      )
      setActiveJob(null)
    }
  }, [activeJob, job, jobError])

  const pruneImagesMutation = useMutation({
    mutationFn: pruneImages,
    onSuccess: ({ jobId }: { jobId: string }) => {
      toast.success(t("adminDisk.reclaimQueued"))
      setActiveJob({ id: jobId, label: t("adminDisk.reclaimLabel") })
    },
    onError: (err: unknown) =>
      notifyMutationError(err, t("adminDisk.reclaimFailed")),
  })

  const pruneBuildCacheMutation = useMutation({
    mutationFn: pruneBuildCache,
    onSuccess: ({ jobId }: { jobId: string }) => {
      toast.success(t("adminDisk.pruneQueued"))
      setActiveJob({ id: jobId, label: t("adminDisk.pruneLabel") })
    },
    onError: (err: unknown) =>
      notifyMutationError(err, t("adminDisk.pruneFailed")),
  })

  const dockerCleanupMutation = useMutation({
    mutationFn: cleanupDocker,
    onSuccess: ({ jobId }: { jobId: string }) => {
      toast.success(t("adminDisk.cleanupQueued"))
      setActiveJob({ id: jobId, label: t("adminDisk.cleanupLabel") })
    },
    onError: (err: unknown) =>
      notifyMutationError(err, t("adminDisk.cleanupFailed")),
  })

  const measuredLabel = !data
    ? null
    : data.stale
      ? t(data.refreshedAt ? "adminDisk.refreshing" : "adminDisk.measuring")
      : data.refreshedAt
        ? t("adminDisk.measuredAt", {
            // Absolute rather than relative: nothing re-renders this panel
            // on a timer, so an "N seconds ago" label would freeze.
            time: dateFormat.time(data.refreshedAt),
          })
        : t("common:unavailable")
  const firstMeasurePending = data?.refreshedAt === null && data.stale
  const cleanupBusy = activeJob !== null

  return (
    <ShellPage
      title={t("adminDisk.title")}
      description={t("adminDisk.description")}
      actions={
        <>
          {measuredLabel ? (
            <span
              aria-live="polite"
              className="text-[13px] font-medium text-muted-foreground"
            >
              {measuredLabel}
            </span>
          ) : null}
          <Button
            type="button"
            variant="outline"
            loading={isRefreshing}
            onClick={() => refreshMutation.mutate()}
          >
            <RiRefreshLine />
            {t("common:refresh")}
          </Button>
        </>
      }
    >
      {error || data?.refreshFailed ? (
        <div role="alert" className={cn(ALERT, "flex items-start gap-2")}>
          <RiErrorWarningLine
            aria-hidden="true"
            className="mt-0.5 size-4 shrink-0"
          />
          {t(error ? "adminDisk.loadFailed" : "adminDisk.refreshFailed")}
        </div>
      ) : null}

      {activeJob ? (
        <p
          className={cn(CARD, "flex-row items-center gap-2 text-sm")}
          aria-live="polite"
        >
          <RiLoader4Line
            aria-hidden="true"
            className="size-4 shrink-0 animate-spin text-muted-foreground motion-reduce:animate-none"
          />
          {activeJob.label}{" "}
          {job?.status === "running"
            ? t("adminDisk.running")
            : t("adminDisk.queued")}
          …
        </p>
      ) : null}

      {isLoading ? (
        <div aria-busy="true" className={cn(CARD, "gap-3")}>
          <div className="h-5 w-32 skeleton-surface rounded" />
          <div className="h-24 skeleton-surface rounded-[10px]" />
        </div>
      ) : data?.host ? (
        <HostUsageCard host={data.host} />
      ) : null}

      <DiskSharesCard usage={data} loading={isLoading} />

      <section aria-labelledby="disk-docker-heading" className="space-y-4">
        <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
          <h2
            id="disk-docker-heading"
            className="text-base font-medium text-foreground"
          >
            {t("adminDisk.categories")}
          </h2>
          {data?.refreshedAt ? (
            <span className="text-[13px] font-medium text-muted-foreground">
              {t("adminDisk.imageLayers", {
                bytes: formatBytes(data.layersSizeBytes),
              })}
            </span>
          ) : isLoading ? (
            <span
              aria-hidden="true"
              className="h-[18px] w-36 rounded skeleton-surface"
            />
          ) : null}
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
          {isLoading || firstMeasurePending
            ? Object.entries(CATEGORY_KEYS).map(([kind, key]) => (
                <div key={kind} className={cn(CARD, "gap-3")} aria-busy="true">
                  <p className="text-sm font-medium text-muted-foreground">
                    {t(key)}
                  </p>
                  <div className="h-7 w-24 skeleton-surface rounded" />
                  <div className="h-10 skeleton-surface rounded" />
                </div>
              ))
            : data?.categories.map((category) => (
                <CategoryCard key={category.kind} category={category}>
                  {category.kind === "images" ? (
                    <Button
                      type="button"
                      variant="outline"
                      className="w-full"
                      loading={pruneImagesMutation.isPending}
                      disabled={cleanupBusy}
                      onClick={() => pruneImagesMutation.mutate()}
                    >
                      <RiDeleteBin6Line />
                      {t("adminDisk.reclaimImages")}
                    </Button>
                  ) : category.kind === "build_cache" ? (
                    <Button
                      type="button"
                      variant="outline"
                      className="w-full"
                      loading={pruneBuildCacheMutation.isPending}
                      disabled={cleanupBusy}
                      onClick={() => pruneBuildCacheMutation.mutate()}
                    >
                      <RiEraserLine />
                      {t("adminDisk.pruneCache")}
                    </Button>
                  ) : null}
                </CategoryCard>
              ))}
        </div>

        <div
          className={cn(
            CARD,
            "gap-3 sm:flex-row sm:items-center sm:justify-between"
          )}
        >
          <div className="min-w-0 space-y-0.5">
            <p className="text-sm font-medium text-muted-foreground">
              {t("adminDisk.kpi.reclaimable")}
            </p>
            {data?.cleanupReclaimableBytes != null ? (
              <p className="text-2xl leading-[34px] font-medium text-foreground tabular-nums">
                {formatBytes(data.cleanupReclaimableBytes)}
              </p>
            ) : !data ? (
              <div
                aria-busy="true"
                className="h-[34px] w-28 skeleton-surface rounded"
              />
            ) : (
              <p className="py-[7px] text-sm leading-5 font-medium text-muted-foreground">
                {t(data.stale ? "adminDisk.measuring" : "common:unavailable")}
              </p>
            )}
            <p className="max-w-xl text-[13px] leading-[18px] text-muted-foreground">
              {t(
                data?.cleanupReclaimableBytes != null || !data || data.stale
                  ? "adminDisk.kpi.reclaimableHint"
                  : "adminDisk.kpi.measurementMissingHint"
              )}
            </p>
          </div>
          <DockerCleanupDialog
            usage={data}
            pending={dockerCleanupMutation.isPending}
            disabled={cleanupBusy}
            onClean={(selection) =>
              dockerCleanupMutation.mutateAsync(selection)
            }
          />
        </div>
      </section>

      <DiskInsightsPanel usage={data} usageLoading={isLoading} />

      <CleanupHistory jobs={history} loading={historyLoading} />
    </ShellPage>
  )
}

function HostUsageCard({
  host,
}: {
  host: NonNullable<DiskUsageResponse["host"]>
}): React.JSX.Element {
  const { t } = useTranslation("monitoring")
  const insights = useDiskInsights()
  const pct =
    host.totalBytes > 0
      ? Math.min((host.usedBytes / host.totalBytes) * 100, 100)
      : 0
  const inodePct =
    host.inodesTotal && host.inodesUsed !== null
      ? Math.min(100, (host.inodesUsed / host.inodesTotal) * 100)
      : null
  const growth = insights.data?.growth7dBytes ?? null
  const runway = insights.data?.daysTo90Percent ?? null
  const first = insights.data?.history[0]
  // Why the trend has no number yet, in the tile's place.
  const trendPending = insights.isLoading
    ? null
    : insights.error
      ? t("adminDisk.kpi.historyError")
      : t(
          !first || Date.parse(first.measuredAt) > Date.now() - 7 * 86_400_000
            ? "adminDisk.kpi.collectingValue"
            : "adminDisk.kpi.insufficientHistory"
        )

  return (
    <section
      aria-label={t("adminDisk.hostUsage")}
      className={cn(
        CARD,
        "gap-4 lg:grid lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] lg:items-stretch"
      )}
    >
      <div className="flex min-w-0 flex-col gap-1">
        <p className="flex items-center gap-1.5 text-sm font-medium text-muted-foreground">
          <RiHardDriveLine aria-hidden="true" className="size-4" />
          {t("adminDisk.hostDisk")}
        </p>
        <p className="text-[32px] leading-10 font-medium text-foreground tabular-nums">
          {pct.toFixed(0)}%
        </p>
        <p className="text-[13px] leading-[18px] font-medium text-muted-foreground">
          {t("adminDisk.usedOf", {
            used: formatBytes(host.usedBytes),
            total: formatBytes(host.totalBytes),
          })}
          {" · "}
          {t("adminDisk.free", { bytes: formatBytes(host.freeBytes) })}
        </p>
        <div
          className={cn(TRACK, "mt-2 h-2 lg:mt-auto")}
          role="progressbar"
          aria-label={t("adminDisk.hostUsage")}
          aria-valuenow={Math.round(pct)}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <div
            className={cn(
              "h-full rounded-full transition-[width] duration-500 ease-out motion-reduce:transition-none",
              diskBarTone(pct)
            )}
            style={{ width: `${pct}%` }}
          />
        </div>
      </div>

      <dl className="grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-3">
        <TrendTile
          label={t("adminDisk.kpi.growth")}
          value={
            growth !== null
              ? `${growth > 0 ? "+" : ""}${formatBytes(growth)}`
              : null
          }
          pending={trendPending}
          hint={t(
            growth !== null
              ? "adminDisk.kpi.growthHint"
              : "adminDisk.kpi.needsWeek"
          )}
        />
        <TrendTile
          label={t("adminDisk.kpi.runway")}
          value={
            runway !== null
              ? t("adminDisk.kpi.days", { count: Math.ceil(runway) })
              : growth !== null && growth <= 0
                ? t("adminDisk.kpi.stableOrDecreasing")
                : null
          }
          pending={trendPending}
          hint={t(
            growth !== null && growth <= 0
              ? "adminDisk.kpi.notGrowing"
              : runway !== null
                ? "adminDisk.kpi.runwayHint"
                : "adminDisk.kpi.needsWeek"
          )}
        />
        <TrendTile
          label={t("adminDisk.kpi.inodes")}
          value={inodePct !== null ? `${inodePct.toFixed(1)}%` : null}
          pending={t("adminDisk.kpi.measurementMissing")}
          hint={t("adminDisk.kpi.inodesHint")}
        />
      </dl>
    </section>
  )
}

function TrendTile({
  label,
  value,
  pending,
  hint,
}: {
  label: string
  /** null while the figure cannot be computed yet. */
  value: string | null
  /**
   * Shown in place of the figure, in body size: a state is not a metric.
   * null while loading.
   */
  pending: string | null
  hint: string
}): React.JSX.Element {
  return (
    <div className={cn(TILE, "gap-0.5")}>
      <dt className="text-[13px] leading-[18px] font-medium text-muted-foreground">
        {label}
      </dt>
      <dd
        className={
          value !== null
            ? "text-2xl leading-[34px] font-medium text-foreground tabular-nums"
            : "py-[7px] text-sm leading-5 font-medium text-muted-foreground"
        }
      >
        {value ?? pending ?? (
          <span
            aria-busy="true"
            className="block h-5 w-20 rounded skeleton-surface"
          />
        )}
      </dd>
      <p className="text-[11px] leading-4 text-muted-foreground">{hint}</p>
    </div>
  )
}

function CategoryCard({
  category,
  children,
}: {
  category: DiskUsageResponse["categories"][number]
  /** The cleanup that frees this category, when one exists. */
  children?: React.ReactNode
}): React.JSX.Element {
  const { t } = useTranslation("monitoring")
  return (
    <div className={cn(CARD, "gap-2")}>
      <p className="text-sm font-medium text-muted-foreground">
        {t(CATEGORY_KEYS[category.kind])}
      </p>
      <p className="text-2xl leading-[34px] font-medium text-foreground tabular-nums">
        {formatBytes(category.totalBytes)}
      </p>
      <dl className="grid grid-cols-2 gap-1 text-[13px] leading-[18px] font-medium text-muted-foreground">
        <dt>{t("adminDisk.reclaimable")}</dt>
        <dd className="text-right text-foreground tabular-nums">
          {formatBytes(category.reclaimableBytes)}
        </dd>
        <dt>{t("adminDisk.count")}</dt>
        <dd className="text-right text-foreground tabular-nums">
          {category.count}
        </dd>
      </dl>
      {children ? <div className="mt-auto pt-2">{children}</div> : null}
    </div>
  )
}

function CleanupHistory({
  jobs,
  loading,
}: {
  jobs: Array<DiskJobStatus>
  loading: boolean
}): React.JSX.Element {
  const { t, i18n } = useTranslation("monitoring")
  return (
    <section
      aria-labelledby="disk-history-heading"
      className={cn(CARD, "gap-3")}
    >
      <h2
        id="disk-history-heading"
        className="text-base font-medium text-foreground"
      >
        {t("adminDisk.history")}
      </h2>
      {loading ? (
        <div aria-busy="true" className="space-y-3">
          <div className="h-5 rounded skeleton-surface" />
          <div className="h-5 rounded skeleton-surface" />
        </div>
      ) : jobs.length === 0 ? (
        <p className="text-[13px] leading-[18px] font-medium text-muted-foreground">
          {t("adminDisk.historyEmpty")}
        </p>
      ) : (
        <ul className="-mx-4 divide-y divide-border/60">
          {jobs.map((entry) => {
            const status = JOB_STATUS[entry.status]
            const gain = reclaimedBytes(entry)
            const at = entry.finishedAt ?? entry.startedAt
            return (
              <li
                key={entry.jobId}
                className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5"
              >
                <span className="min-w-0 flex-1 text-sm font-medium text-foreground">
                  {t(JOB_LABEL_KEYS[entry.kind])}
                </span>
                {gain !== null ? (
                  <span className="text-[13px] font-medium text-foreground tabular-nums">
                    {t("adminDisk.reclaimed", {
                      bytes: formatBytes(gain),
                    }).trim()}
                  </span>
                ) : null}
                {at ? (
                  <time
                    dateTime={at}
                    className="text-[13px] text-muted-foreground tabular-nums"
                  >
                    {new Date(at).toLocaleString(i18n.resolvedLanguage)}
                  </time>
                ) : null}
                <Badge variant={status.variant}>{t(status.key)}</Badge>
                {entry.errorMessage ? (
                  <p className="w-full text-[13px] leading-[18px] break-words text-destructive">
                    {entry.errorMessage}
                  </p>
                ) : null}
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
