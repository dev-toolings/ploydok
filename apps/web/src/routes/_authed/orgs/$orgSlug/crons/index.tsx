// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { Link, createFileRoute, useNavigate } from "@tanstack/react-router"
import { RiAddLine, RiSearchLine } from "@remixicon/react"
import { Button } from "@workspace/ui/components/button"
import { DataTable } from "@workspace/ui/components/data-table"
import { Input } from "@workspace/ui/components/input"
import { Tabs, TabsList, TabsTrigger } from "@workspace/ui/components/tabs"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import { CronForm } from "../../../../../components/crons/CronForm"
import { CronLoadError } from "../../../../../components/crons/CronLoadError"
import { CronStatusBadge } from "../../../../../components/crons/CronStatusBadge"
import { RunStrip } from "../../../../../components/crons/RunBars"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "../../../../../components/i18n/dialog"
import { ShellPage } from "../../../../../components/layout/AppShell"
import { useApps } from "../../../../../lib/apps"
import { describeCrontab } from "../../../../../lib/cron-reading"
import { usePendingAction } from "../../../../../lib/hooks/use-pending-action"
import { useCurrentOrganization } from "../../../../../lib/organizations"
import { createPageHead } from "../../../../../lib/page-metadata"
import {
  cronHealth,
  cronStatus,
  useCreateCron,
  useCrons,
} from "../../../../../lib/scheduled-jobs"
import { LocalDateTime } from "../../../../../lib/time-zone"
import type { ColumnDef } from "@workspace/ui/components/data-table"
import type {
  ScheduledJobCreateInput,
  ScheduledJobListItem,
} from "@ploydok/shared"
import type { CronHealth } from "../../../../../lib/scheduled-jobs"

const HEALTH_TABS = ["all", "healthy", "failing", "pending", "paused"] as const
type HealthTab = (typeof HEALTH_TABS)[number]

interface CronsSearch {
  q?: string
  health?: CronHealth
}

export const Route = createFileRoute("/_authed/orgs/$orgSlug/crons/")({
  head: createPageHead("crons"),
  validateSearch: (search: Record<string, unknown>): CronsSearch => {
    const health = HEALTH_TABS.find(
      (tab): tab is CronHealth => tab !== "all" && tab === search.health
    )
    return {
      ...(typeof search.q === "string" && search.q ? { q: search.q } : {}),
      ...(health ? { health } : {}),
    }
  },
  component: CronsPage,
})

function CronsPage(): React.JSX.Element {
  const { t } = useTranslation("crons")
  const { orgSlug } = Route.useParams()
  const search = Route.useSearch()
  const navigate = useNavigate()
  const organization = useCurrentOrganization()
  const crons = useCrons(orgSlug)
  const apps = useApps(organization?.id)
  const [creating, setCreating] = React.useState(false)
  const newCronRef = React.useRef<HTMLButtonElement>(null)

  const jobs = crons.data ?? []
  const counts: Record<HealthTab, number> = {
    all: jobs.length,
    healthy: 0,
    failing: 0,
    pending: 0,
    paused: 0,
  }
  for (const job of jobs) counts[cronHealth(job)] += 1

  const needle = (search.q ?? "").trim().toLowerCase()
  const rows = jobs.filter(
    (job) =>
      (!search.health || cronHealth(job) === search.health) &&
      job.name.toLowerCase().includes(needle)
  )

  const setSearch = (changes: CronsSearch) =>
    void navigate({
      to: ".",
      search: { ...search, ...changes },
      replace: true,
    })

  const columns: Array<ColumnDef<ScheduledJobListItem>> = [
    {
      id: "name",
      header: t("list.cron"),
      cell: ({ row: { original: job } }) => (
        <div className="flex max-w-64 min-w-0 flex-col">
          <Link
            to="/orgs/$orgSlug/crons/$jobId"
            params={{ orgSlug, jobId: job.id }}
            onClick={(event) => event.stopPropagation()}
            className="truncate font-medium text-foreground hover:underline"
            title={job.name}
          >
            {job.name}
          </Link>
          <span className="truncate text-xs text-muted-foreground">
            {job.image ??
              apps.data?.find((app) => app.id === job.app_id)?.name ??
              t("list.application")}
          </span>
        </div>
      ),
    },
    {
      id: "schedule",
      header: t("list.schedule"),
      cell: ({ row: { original: job } }) => {
        const reading = describeCrontab(job.schedule_cron, t)
        return (
          <div className="flex max-w-64 min-w-0 flex-col">
            {reading ? (
              <span className="truncate" title={reading}>
                {reading}
              </span>
            ) : null}
            <span className="truncate text-xs text-muted-foreground">
              <span className="font-mono">{job.schedule_cron}</span>
              {` · ${job.timezone}`}
            </span>
          </div>
        )
      },
    },
    {
      id: "status",
      header: t("common:status"),
      cell: ({ row: { original: job } }) => (
        <CronStatusBadge status={cronStatus(job)} />
      ),
    },
    {
      id: "runs",
      header: t("list.lastRuns"),
      cell: ({ row: { original: job } }) => (
        <RunStrip runs={job.recent_runs} name={job.name} />
      ),
    },
    {
      id: "last",
      header: t("list.lastRun"),
      cell: ({ row: { original: job } }) => (
        <span className="whitespace-nowrap text-muted-foreground tabular-nums">
          {job.last_run_at ? (
            <LocalDateTime value={job.last_run_at} />
          ) : (
            t("list.never")
          )}
        </span>
      ),
    },
    {
      id: "next",
      header: t("list.nextRun"),
      cell: ({ row: { original: job } }) => (
        <span className="whitespace-nowrap text-muted-foreground tabular-nums">
          {job.enabled && job.next_run_at ? (
            <LocalDateTime value={job.next_run_at} />
          ) : (
            t("list.none")
          )}
        </span>
      ),
    },
  ]

  return (
    <ShellPage
      title={t("title")}
      description={t("description")}
      eyebrow={organization?.name ?? t("common:nav.workspace")}
      actions={
        // The empty state carries this button until there is a list.
        jobs.length > 0 ? (
          <Button ref={newCronRef} size="sm" onClick={() => setCreating(true)}>
            <RiAddLine className="size-4" aria-hidden="true" />
            {t("list.new")}
          </Button>
        ) : null
      }
    >
      {crons.error && !crons.data ? (
        <CronLoadError
          error={crons.error}
          retrying={crons.isFetching}
          onRetry={() => void crons.refetch()}
        />
      ) : !crons.data ? (
        <div
          role="status"
          aria-label={t("list.loading")}
          className="flex flex-col gap-3"
        >
          <div className="h-9 w-full max-w-md skeleton-surface rounded-lg" />
          {[0, 1, 2, 3].map((row) => (
            <div key={row} className="h-14 skeleton-surface rounded-xl" />
          ))}
        </div>
      ) : jobs.length === 0 ? (
        <div className="flex flex-col items-center justify-center gap-1 rounded-2xl border border-dashed border-panel-border bg-panel-inset px-4 py-16 text-center">
          <p className="text-sm font-medium">{t("list.empty")}</p>
          <p className="max-w-md text-sm text-muted-foreground">
            {t("list.emptyHint")}
          </p>
          <Button
            ref={newCronRef}
            size="sm"
            className="mt-3"
            onClick={() => setCreating(true)}
          >
            <RiAddLine className="size-4" aria-hidden="true" />
            {t("list.new")}
          </Button>
        </div>
      ) : (
        <section className="flex w-full min-w-0 flex-col gap-3 rounded-2xl border border-[#ebebeb] py-3 dark:border-neutral-800">
          <div className="flex flex-col gap-3 px-3 sm:flex-row sm:items-center sm:justify-between">
            <Tabs
              value={search.health ?? "all"}
              onValueChange={(value) =>
                setSearch({
                  health: value === "all" ? undefined : (value as CronHealth),
                })
              }
              className="min-w-0"
            >
              <TabsList
                aria-label={t("list.healthFilter")}
                className="max-w-full justify-start overflow-x-auto overflow-y-hidden"
              >
                {HEALTH_TABS.map((tab) => (
                  <TabsTrigger key={tab} value={tab} className="flex-none">
                    {t(`health.${tab}`)}
                    <span className="text-xs text-muted-foreground tabular-nums">
                      {counts[tab]}
                    </span>
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
            <div className="relative sm:w-64">
              <RiSearchLine
                aria-hidden="true"
                className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
              />
              <Input
                type="search"
                value={search.q ?? ""}
                onChange={(event) =>
                  setSearch({ q: event.target.value || undefined })
                }
                className="pl-8"
                placeholder={t("list.search")}
                aria-label={t("list.search")}
              />
            </div>
          </div>
          {rows.length > 0 ? (
            <DataTable<ScheduledJobListItem>
              columns={columns}
              rows={rows}
              pageSize={20}
              paginate={rows.length > 20}
              flush
              onRowClick={(job) =>
                void navigate({
                  to: "/orgs/$orgSlug/crons/$jobId",
                  params: { orgSlug, jobId: job.id },
                })
              }
            />
          ) : (
            <div className="flex flex-col items-center gap-3 px-3 py-10">
              <p role="status" className="text-sm text-muted-foreground">
                {t("list.noMatch")}
              </p>
              <Button
                variant="outline"
                size="sm"
                onClick={() => setSearch({ q: undefined, health: undefined })}
              >
                {t("list.clearFilters")}
              </Button>
            </div>
          )}
        </section>
      )}

      <Dialog open={creating} onOpenChange={setCreating}>
        <DialogContent
          // No DialogTrigger here, so Radix cannot give the focus back itself.
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            newCronRef.current?.focus()
          }}
          className="max-h-[90svh] overflow-y-auto sm:max-w-3xl lg:max-w-5xl"
        >
          <DialogHeader>
            <DialogTitle>{t("list.new")}</DialogTitle>
            <DialogDescription>{t("form.description")}</DialogDescription>
          </DialogHeader>
          <CreateCron orgSlug={orgSlug} />
        </DialogContent>
      </Dialog>
    </ShellPage>
  )
}

/** Mounted with the dialog, so closing it drops the draft and its error. */
function CreateCron({ orgSlug }: { orgSlug: string }): React.JSX.Element {
  const { t } = useTranslation("crons")
  const navigate = useNavigate()
  const create = useCreateCron(orgSlug)
  const action = usePendingAction(
    async (input: ScheduledJobCreateInput) => {
      const job = await create.mutateAsync(input)
      toast.success(t("toasts.created"))
      await navigate({
        to: "/orgs/$orgSlug/crons/$jobId",
        params: { orgSlug, jobId: job.id },
      })
    },
    { keepPendingOnSuccess: true }
  )
  return (
    <CronForm
      orgSlug={orgSlug}
      pending={action.pending}
      error={create.error?.message ?? null}
      // The form shows the error through `create.error`.
      onSubmit={(input) => void action.run(input).catch(() => undefined)}
    />
  )
}
