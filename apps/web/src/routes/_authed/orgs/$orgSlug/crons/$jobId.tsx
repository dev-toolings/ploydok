// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { createFileRoute, useNavigate } from "@tanstack/react-router"
import {
  RiDeleteBinLine,
  RiPauseLine,
  RiPlayLine,
  RiTimerFlashLine,
} from "@remixicon/react"
import {
  Alert,
  AlertDescription,
  AlertTitle,
} from "@workspace/ui/components/alert"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@workspace/ui/components/alert-dialog"
import { TableFrame } from "@workspace/ui/components/table-frame"
import { Button } from "@workspace/ui/components/button"
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@workspace/ui/components/tabs"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import { CronForm, NextRuns } from "../../../../../components/crons/CronForm"
import { CronLoadError } from "../../../../../components/crons/CronLoadError"
import { CronStatusBadge } from "../../../../../components/crons/CronStatusBadge"
import { DurationChart } from "../../../../../components/crons/RunBars"
import { ShellPage } from "../../../../../components/layout/AppShell"
import {
  crontabBreakdown,
  describeCrontab,
} from "../../../../../lib/cron-reading"
import { usePendingAction } from "../../../../../lib/hooks/use-pending-action"
import { useCurrentOrganization } from "../../../../../lib/organizations"
import { createPageHead } from "../../../../../lib/page-metadata"
import {
  cronStatus,
  formatSeconds,
  runSeconds,
  useCron,
  useCronRun,
  useCronRuns,
  useDeleteCron,
  useRunCron,
  useUpdateCron,
} from "../../../../../lib/scheduled-jobs"
import { LocalDateTime } from "../../../../../lib/time-zone"
import type {
  ScheduledJobDetail,
  ScheduledJobRunSummary,
} from "@ploydok/shared"

const TABS = ["overview", "runs", "settings"] as const
type Tab = (typeof TABS)[number]

export const Route = createFileRoute("/_authed/orgs/$orgSlug/crons/$jobId")({
  head: createPageHead("cron"),
  validateSearch: (search: Record<string, unknown>): { tab?: Tab } => {
    const tab = TABS.find((value) => value === search.tab)
    return tab && tab !== "overview" ? { tab } : {}
  },
  component: CronPage,
})

function CronPage(): React.JSX.Element {
  const { t } = useTranslation("crons")
  const { orgSlug, jobId } = Route.useParams()
  const { tab = "overview" } = Route.useSearch()
  const navigate = useNavigate()
  const organization = useCurrentOrganization()
  const cron = useCron(orgSlug, jobId)
  const job = cron.data

  return (
    <ShellPage
      title={job?.name ?? t("detail.title")}
      description={
        job ? (
          <span className="flex flex-wrap items-center gap-2">
            <CronStatusBadge status={cronStatus(job)} />
            {describeCrontab(job.schedule_cron, t) ?? (
              <span className="font-mono">{job.schedule_cron}</span>
            )}
          </span>
        ) : null
      }
      eyebrow={organization?.name ?? t("common:nav.workspace")}
      actions={job ? <CronActions orgSlug={orgSlug} job={job} /> : null}
    >
      {cron.error && !job ? (
        cron.error.status === 404 ? (
          <div role="alert" className="flex flex-col items-start gap-3">
            <p className="text-sm">{t("errors.notFound")}</p>
            <Button
              variant="outline"
              size="sm"
              onClick={() =>
                void navigate({
                  to: "/orgs/$orgSlug/crons",
                  params: { orgSlug },
                })
              }
            >
              {t("detail.backToList")}
            </Button>
          </div>
        ) : (
          <CronLoadError
            error={cron.error}
            retrying={cron.isFetching}
            onRetry={() => void cron.refetch()}
          />
        )
      ) : !job ? (
        <SkeletonRows label={t("detail.loading")} />
      ) : (
        <Tabs
          value={tab}
          onValueChange={(value) =>
            void navigate({
              to: ".",
              search: value === "overview" ? {} : { tab: value as Tab },
              replace: true,
            })
          }
          className="min-w-0 gap-5"
        >
          <TabsList>
            {TABS.map((value) => (
              <TabsTrigger key={value} value={value}>
                {t(`detail.tabs.${value}`)}
              </TabsTrigger>
            ))}
          </TabsList>
          <TabsContent value="overview" className="min-w-0">
            <Overview orgSlug={orgSlug} job={job} />
          </TabsContent>
          <TabsContent value="runs" className="min-w-0">
            <Runs orgSlug={orgSlug} jobId={job.id} />
          </TabsContent>
          <TabsContent value="settings" className="min-w-0">
            <Settings key={job.id} orgSlug={orgSlug} job={job} />
          </TabsContent>
        </Tabs>
      )}
    </ShellPage>
  )
}

function SkeletonRows({ label }: { label: string }): React.JSX.Element {
  return (
    <div role="status" aria-label={label} className="flex flex-col gap-3">
      {[0, 1, 2].map((row) => (
        <div key={row} className="h-20 skeleton-surface rounded-2xl" />
      ))}
    </div>
  )
}

function CronActions({
  orgSlug,
  job,
}: {
  orgSlug: string
  job: ScheduledJobDetail
}): React.JSX.Element {
  const { t } = useTranslation("crons")
  const run = useRunCron(orgSlug, job.id)
  const update = useUpdateCron(orgSlug, job.id)
  const running = job.last_run_status === "running"

  return (
    <div className="flex flex-wrap gap-2">
      <Button
        variant="outline"
        size="sm"
        loading={update.isPending}
        onClick={() =>
          update.mutate(
            { enabled: !job.enabled },
            {
              onSuccess: () =>
                toast.success(
                  t(job.enabled ? "toasts.paused" : "toasts.resumed")
                ),
              onError: (error) => toast.error(error.message),
            }
          )
        }
      >
        {job.enabled ? (
          <RiPauseLine className="size-4" aria-hidden="true" />
        ) : (
          <RiPlayLine className="size-4" aria-hidden="true" />
        )}
        {job.enabled ? t("actions.pause") : t("actions.resume")}
      </Button>
      <Button
        size="sm"
        loading={run.isPending}
        disabled={running}
        onClick={() =>
          run.mutate(undefined, {
            onSuccess: () => toast.success(t("toasts.started")),
            onError: (error) =>
              toast.error(
                error.status === 409
                  ? t("toasts.alreadyRunning")
                  : error.message
              ),
          })
        }
      >
        <RiTimerFlashLine className="size-4" aria-hidden="true" />
        {running ? t("status.running") : t("actions.runNow")}
      </Button>
    </div>
  )
}

function Section({
  title,
  children,
}: {
  title: string
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <section className="flex min-w-0 flex-col gap-3 rounded-2xl border border-[#ebebeb] p-4 dark:border-neutral-800">
      <h2 className="text-sm font-medium">{title}</h2>
      {children}
    </section>
  )
}

function Overview({
  orgSlug,
  job,
}: {
  orgSlug: string
  job: ScheduledJobDetail
}): React.JSX.Element {
  const { t, i18n } = useTranslation("crons")
  const history = useCronRuns(orgSlug, job.id)
  const breakdown = crontabBreakdown(job.schedule_cron, t)
  const stats = history.data?.stats
  const finished = stats ? stats.succeeded + stats.failed + stats.missed : 0
  const seconds = (value: number | null) =>
    value === null ? t("list.none") : formatSeconds(value, i18n.language)
  const cards = [
    {
      label: t("detail.successRate"),
      value:
        stats && finished > 0
          ? new Intl.NumberFormat(i18n.language, {
              style: "percent",
              maximumFractionDigits: 1,
            }).format(stats.succeeded / finished)
          : t("list.none"),
      hint: t("detail.successRateHint", { count: finished }),
    },
    {
      label: t("detail.failures"),
      value: stats?.failed,
      hint: t("detail.failuresHint"),
    },
    {
      label: t("detail.missed"),
      value: stats?.missed,
      hint: t("detail.missedHint"),
    },
    {
      label: t("detail.typicalDuration"),
      value: seconds(stats?.p50_seconds ?? null),
      hint: t("detail.p95", { value: seconds(stats?.p95_seconds ?? null) }),
    },
  ]

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {job.incident_open ? (
        <Alert variant="destructive">
          <AlertTitle>{t("detail.incidentOpen")}</AlertTitle>
          <AlertDescription>
            {t("detail.incidentHint", { count: job.recovery_threshold })}
          </AlertDescription>
        </Alert>
      ) : null}

      {history.error && !history.data ? (
        <CronLoadError
          error={history.error}
          retrying={history.isFetching}
          onRetry={() => void history.refetch()}
        />
      ) : (
        <>
          <div
            className="grid grid-cols-2 gap-4 lg:grid-cols-4"
            aria-busy={!stats}
          >
            {cards.map((card) => (
              <div
                key={card.label}
                className="min-w-0 rounded-2xl bg-panel p-4"
              >
                <p className="text-sm font-medium text-muted-foreground">
                  {card.label}
                </p>
                {stats ? (
                  <>
                    <p className="text-2xl leading-[34px] font-medium text-foreground tabular-nums">
                      {card.value}
                    </p>
                    <p className="text-xs text-muted-foreground">{card.hint}</p>
                  </>
                ) : (
                  <div className="my-[3px] h-11 w-24 skeleton-surface rounded" />
                )}
              </div>
            ))}
          </div>
          <Section title={t("detail.durations")}>
            {history.data ? (
              <DurationChart runs={history.data.runs} />
            ) : (
              <div className="h-32 skeleton-surface rounded" />
            )}
          </Section>
        </>
      )}

      <div className="grid min-w-0 gap-4 lg:grid-cols-2">
        <Section title={t("list.schedule")}>
          <p className="text-sm">
            <span className="font-mono">{job.schedule_cron}</span>
            <span className="text-muted-foreground">{` · ${job.timezone}`}</span>
          </p>
          {breakdown ? (
            <TableFrame className="px-3">
              <table className="w-full text-sm">
                <tbody>
                  {breakdown.map((row) => (
                    <tr
                      key={row.field}
                      className="border-b border-border last:border-b-0"
                    >
                      <th
                        scope="row"
                        className="py-1.5 pr-3 text-left font-normal text-muted-foreground"
                      >
                        {t(`cronField_${row.field}`)}
                      </th>
                      <td className="py-1.5 pr-3 font-mono text-xs">
                        {row.raw}
                      </td>
                      <td className="py-1.5">{row.meaning}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableFrame>
          ) : (
            <p className="text-sm text-muted-foreground">
              {t("detail.noReading")}
            </p>
          )}
        </Section>
        <Section title={t("detail.nextRuns")}>
          {job.enabled ? (
            <NextRuns
              orgSlug={orgSlug}
              expression={job.schedule_cron}
              timezone={job.timezone}
            />
          ) : (
            <p className="text-sm text-muted-foreground">
              {t("detail.pausedHint")}
            </p>
          )}
        </Section>
      </div>
    </div>
  )
}

function Runs({
  orgSlug,
  jobId,
}: {
  orgSlug: string
  jobId: string
}): React.JSX.Element {
  const { t } = useTranslation("crons")
  const history = useCronRuns(orgSlug, jobId)
  if (!history.data) {
    return history.error ? (
      <CronLoadError
        error={history.error}
        retrying={history.isFetching}
        onRetry={() => void history.refetch()}
      />
    ) : (
      <SkeletonRows label={t("detail.loading")} />
    )
  }
  if (history.data.runs.length === 0) {
    return <p className="text-sm text-muted-foreground">{t("detail.noRuns")}</p>
  }
  return (
    <div className="flex flex-col gap-3">
      <p className="text-sm text-muted-foreground">{t("detail.retention")}</p>
      <ol className="flex min-w-0 flex-col gap-2">
        {history.data.runs.map((run) => (
          <RunItem key={run.id} orgSlug={orgSlug} jobId={jobId} run={run} />
        ))}
      </ol>
    </div>
  )
}

function RunItem({
  orgSlug,
  jobId,
  run,
}: {
  orgSlug: string
  jobId: string
  run: ScheduledJobRunSummary
}): React.JSX.Element {
  const { t, i18n } = useTranslation("crons")
  const [open, setOpen] = React.useState(false)
  const seconds = runSeconds(run)
  return (
    <li className="min-w-0 rounded-xl border border-[#ebebeb] dark:border-neutral-800">
      <details onToggle={(event) => setOpen(event.currentTarget.open)}>
        <summary className="flex min-h-11 cursor-pointer flex-wrap items-center gap-x-3 gap-y-1 rounded-xl px-3 py-2 text-sm focus-visible:outline-2 focus-visible:outline-ring">
          <CronStatusBadge status={run.status} />
          <span className="tabular-nums">
            <LocalDateTime value={run.scheduled_for ?? run.started_at} />
          </span>
          {seconds === null ? null : (
            <span className="text-muted-foreground tabular-nums">
              {formatSeconds(seconds, i18n.language)}
            </span>
          )}
          {run.exit_code === null ? null : (
            <span className="text-muted-foreground">
              {t("detail.exitCode", { code: run.exit_code })}
            </span>
          )}
          {run.source === "manual" ? (
            <span className="text-muted-foreground">{t("detail.manual")}</span>
          ) : null}
        </summary>
        {open ? <RunLogs orgSlug={orgSlug} jobId={jobId} run={run} /> : null}
      </details>
    </li>
  )
}

function RunLogs({
  orgSlug,
  jobId,
  run,
}: {
  orgSlug: string
  jobId: string
  run: ScheduledJobRunSummary
}): React.JSX.Element {
  const { t } = useTranslation("crons")
  const logs = useCronRun(orgSlug, jobId, run, true)
  const streams = logs.data
    ? [
        { label: t("detail.stdout"), text: logs.data.output },
        { label: t("detail.stderr"), text: logs.data.error },
      ].filter((stream) => stream.text)
    : []
  return (
    <div className="flex min-w-0 flex-col gap-3 border-t border-[#ebebeb] p-3 dark:border-neutral-800">
      {run.status === "running" ? (
        <p className="text-sm text-muted-foreground">
          {t("detail.logsPending")}
        </p>
      ) : logs.error ? (
        <CronLoadError
          error={logs.error}
          retrying={logs.isFetching}
          onRetry={() => void logs.refetch()}
        />
      ) : !logs.data ? (
        <div className="h-16 skeleton-surface rounded" />
      ) : streams.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t("detail.noLogs")}</p>
      ) : (
        streams.map((stream) => (
          <div key={stream.label} className="flex min-w-0 flex-col gap-1">
            <p className="text-xs font-medium text-muted-foreground">
              {stream.label}
            </p>
            <pre
              tabIndex={0}
              className="max-h-80 overflow-auto rounded-lg bg-muted p-3 font-mono text-xs break-words whitespace-pre-wrap focus-visible:outline-2 focus-visible:outline-ring"
            >
              {stream.text}
            </pre>
          </div>
        ))
      )}
    </div>
  )
}

function Settings({
  orgSlug,
  job,
}: {
  orgSlug: string
  job: ScheduledJobDetail
}): React.JSX.Element {
  const { t } = useTranslation("crons")
  const navigate = useNavigate()
  const update = useUpdateCron(orgSlug, job.id)
  const remove = useDeleteCron(orgSlug, job.id)
  const removal = usePendingAction(
    async () => {
      await remove.mutateAsync()
      toast.success(t("toasts.deleted"))
      await navigate({ to: "/orgs/$orgSlug/crons", params: { orgSlug } })
    },
    { keepPendingOnSuccess: true }
  )

  return (
    <div className="flex max-w-5xl min-w-0 flex-col gap-6">
      <CronForm
        orgSlug={orgSlug}
        job={job}
        pending={update.isPending}
        error={update.error?.message ?? null}
        // `enabled` belongs to the pause button: sending the value this form
        // was opened with could undo it.
        onSubmit={({ enabled: _enabled, ...input }) =>
          update.mutate(input, {
            onSuccess: () => toast.success(t("toasts.saved")),
          })
        }
      />
      <Section title={t("detail.deleteTitle")}>
        <p className="text-sm text-muted-foreground">
          {t("detail.deleteHint")}
        </p>
        <AlertDialog>
          <AlertDialogTrigger asChild>
            <Button
              variant="destructive"
              size="sm"
              className="self-start"
              loading={removal.pending}
            >
              <RiDeleteBinLine className="size-4" aria-hidden="true" />
              {t("detail.deleteTitle")}
            </Button>
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {t("detail.deleteConfirm", { name: job.name })}
              </AlertDialogTitle>
              <AlertDialogDescription>
                {t("detail.deleteHint")}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>{t("common:cancel")}</AlertDialogCancel>
              <AlertDialogAction
                variant="destructive"
                onClick={() =>
                  void removal
                    .run()
                    .catch((error: Error) => toast.error(error.message))
                }
              >
                {t("common:delete")}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </Section>
    </div>
  )
}
