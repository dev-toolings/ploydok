// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { useTranslation } from "react-i18next"
import { Button } from "@workspace/ui/components/button"
import {
  Field,
  FieldDescription,
  FieldLabel,
} from "@workspace/ui/components/field"
import { Input } from "@workspace/ui/components/input"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@workspace/ui/components/select"
import { Textarea } from "@workspace/ui/components/textarea"
import { useDebounce } from "../../lib/hooks/use-debounce"
import { describeCrontab } from "../../lib/cron-reading"
import { useApps } from "../../lib/apps"
import { useCurrentOrganization } from "../../lib/organizations"
import { useCronPreview } from "../../lib/scheduled-jobs"
import { TimeZoneSelect } from "./TimeZoneSelect"
import type {
  ScheduledJobCreateInput,
  ScheduledJobDetail,
} from "@ploydok/shared"

const PRESETS = ["*/5 * * * *", "0 * * * *", "0 3 * * *", "0 9 * * 1"] as const

/** Where the command runs. The API derives it from `kind` and `app_id`. */
type Target = "app" | "app_image" | "image"

function targetOf(job: ScheduledJobDetail): Target {
  if (job.kind === "app_exec") return "app"
  return job.image ? "image" : "app_image"
}

/** Commands typed here run through a shell; others are shown word by word. */
function commandText(command: Array<string> | null): string {
  if (!command) return ""
  const [shell, flag, script] = command
  if (command.length === 3 && shell === "sh" && flag === "-c") return script
  return command
    .map((word) =>
      /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`
    )
    .join(" ")
}

function envText(env: Record<string, string>): string {
  return Object.entries(env)
    .map(([key, value]) => `${key}=${value}`)
    .join("\n")
}

/** The variables, or null when a line is not KEY=value. */
function parseEnv(text: string): Record<string, string> | null {
  const env: Record<string, string> = {}
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue
    const match = /^\s*([A-Za-z_]\w*)=(.*)$/.exec(line)
    if (!match) return null
    env[match[1]] = match[2]
  }
  return env
}

/** The control carries `required`, which screen readers announce. */
function RequiredMark(): React.JSX.Element {
  return (
    <span aria-hidden="true" className="-ml-1 text-destructive">
      *
    </span>
  )
}

export function CronForm({
  orgSlug,
  job,
  pending,
  error,
  onSubmit,
}: {
  orgSlug: string
  /** Set to edit an existing cron. Its target cannot change. */
  job?: ScheduledJobDetail
  pending: boolean
  error: string | null
  onSubmit: (input: ScheduledJobCreateInput) => void
}): React.JSX.Element {
  const { t } = useTranslation("crons")
  const id = React.useId()
  const organization = useCurrentOrganization()
  const apps = useApps(organization?.id)
  const [target, setTarget] = React.useState<Target>(
    job ? targetOf(job) : "app"
  )
  const [appId, setAppId] = React.useState(job?.app_id ?? "")
  const [values, setValues] = React.useState(() => ({
    name: job?.name ?? "",
    image: job?.image ?? "",
    command: commandText(job?.command ?? null),
    env: envText(job?.env ?? {}),
    schedule: job?.schedule_cron ?? "0 3 * * *",
    timezone: job?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    timeout: String((job?.timeout_seconds ?? 300) / 60),
    grace: String((job?.grace_seconds ?? 300) / 60),
    failures: String(job?.failure_threshold ?? 1),
    recoveries: String(job?.recovery_threshold ?? 1),
  }))
  const [envInvalid, setEnvInvalid] = React.useState(false)

  const schedule = useDebounce(values.schedule.trim(), 300)

  const field = (name: keyof typeof values) => ({
    id: `${id}-${name}`,
    name,
    value: values[name],
    onChange: (
      event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>
    ) => {
      const { value } = event.target
      setValues((current) => ({ ...current, [name]: value }))
    },
  })

  function submit(event: React.FormEvent) {
    event.preventDefault()
    const env = parseEnv(values.env)
    setEnvInvalid(env === null)
    if (env === null) return
    // An argv set through the API is kept as is until its text changes.
    const command =
      job?.command && values.command === commandText(job.command)
        ? job.command
        : ["sh", "-c", values.command]
    onSubmit({
      name: values.name.trim(),
      kind: target === "app" ? "app_exec" : "container_run",
      ...(appId && target !== "image" ? { app_id: appId } : {}),
      ...(target === "image" ? { image: values.image.trim() } : {}),
      command,
      env,
      schedule_cron: values.schedule.trim(),
      timezone: values.timezone,
      timeout_seconds: Math.round(Number(values.timeout) * 60),
      grace_seconds: Math.round(Number(values.grace) * 60),
      failure_threshold: Number(values.failures),
      recovery_threshold: Number(values.recoveries),
      enabled: job?.enabled ?? true,
    })
  }

  return (
    <form onSubmit={submit} className="flex min-w-0 flex-col gap-6">
      <div className="grid min-w-0 gap-x-8 gap-y-5 lg:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-5">
          <Field>
            <FieldLabel htmlFor={`${id}-name`}>
              {t("form.name")}
              <RequiredMark />
            </FieldLabel>
            <Input
              {...field("name")}
              required
              maxLength={255}
              autoComplete="off"
              placeholder={t("form.namePlaceholder")}
            />
          </Field>

          <Field>
            <FieldLabel htmlFor={`${id}-target`}>{t("form.target")}</FieldLabel>
            <Select
              value={target}
              onValueChange={(value) => setTarget(value as Target)}
              disabled={Boolean(job)}
            >
              <SelectTrigger id={`${id}-target`} className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="app">{t("form.targets.app")}</SelectItem>
                <SelectItem value="app_image">
                  {t("form.targets.app_image")}
                </SelectItem>
                <SelectItem value="image">{t("form.targets.image")}</SelectItem>
              </SelectContent>
            </Select>
            <FieldDescription>
              {t(`form.targetHints.${target}`)}
            </FieldDescription>
          </Field>

          {target === "image" ? (
            <Field>
              <FieldLabel htmlFor={`${id}-image`}>
                {t("form.image")}
                <RequiredMark />
              </FieldLabel>
              <Input
                {...field("image")}
                required
                autoComplete="off"
                spellCheck={false}
                placeholder="alpine:3.20"
                className="font-mono"
              />
            </Field>
          ) : (
            <Field>
              <FieldLabel htmlFor={`${id}-app`}>
                {t("form.app")}
                {job ? null : <RequiredMark />}
              </FieldLabel>
              <Select
                value={appId}
                onValueChange={setAppId}
                disabled={Boolean(job)}
                required
              >
                <SelectTrigger id={`${id}-app`} className="w-full">
                  <SelectValue
                    placeholder={
                      apps.isLoading
                        ? t("form.appsLoading")
                        : t("form.appChoose")
                    }
                  />
                </SelectTrigger>
                <SelectContent>
                  {(apps.data ?? []).map((app) => (
                    <SelectItem key={app.id} value={app.id}>
                      {app.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {apps.error ? (
                <p role="alert" className="text-sm text-destructive">
                  {t("form.appsError")}
                </p>
              ) : apps.data?.length === 0 ? (
                <FieldDescription>{t("form.appsEmpty")}</FieldDescription>
              ) : null}
            </Field>
          )}

          <Field>
            <FieldLabel htmlFor={`${id}-command`}>
              {t("form.command")}
              <RequiredMark />
            </FieldLabel>
            <Textarea
              {...field("command")}
              required
              rows={2}
              spellCheck={false}
              placeholder="php artisan reports:send"
              className="font-mono"
            />
            <FieldDescription>{t("form.commandHint")}</FieldDescription>
          </Field>

          {target === "app" ? null : (
            <Field>
              <FieldLabel htmlFor={`${id}-env`}>{t("form.env")}</FieldLabel>
              <Textarea
                {...field("env")}
                rows={2}
                spellCheck={false}
                placeholder="KEY=value"
                className="font-mono"
                aria-invalid={envInvalid}
              />
              {envInvalid ? (
                <p role="alert" className="text-sm text-destructive">
                  {t("form.envInvalid")}
                </p>
              ) : (
                <FieldDescription>{t("form.envHint")}</FieldDescription>
              )}
            </Field>
          )}
        </div>
        <div className="flex min-w-0 flex-col gap-5">
          <div className="grid gap-5 sm:grid-cols-2">
            <Field>
              <FieldLabel htmlFor={`${id}-schedule`}>
                {t("form.schedule")}
                <RequiredMark />
              </FieldLabel>
              <Input
                {...field("schedule")}
                required
                autoComplete="off"
                spellCheck={false}
                className="font-mono"
                aria-describedby={`${id}-preview`}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor={`${id}-timezone`}>
                {t("form.timezone")}
              </FieldLabel>
              <TimeZoneSelect
                id={`${id}-timezone`}
                value={values.timezone}
                onChange={(timezone) =>
                  setValues((current) => ({ ...current, timezone }))
                }
              />
            </Field>
          </div>

          <div className="flex flex-wrap gap-2">
            {PRESETS.map((preset) => (
              <Button
                key={preset}
                type="button"
                variant="outline"
                size="xs"
                onClick={() =>
                  setValues((current) => ({ ...current, schedule: preset }))
                }
              >
                {describeCrontab(preset, t)}
              </Button>
            ))}
          </div>

          <div id={`${id}-preview`}>
            <NextRuns
              orgSlug={orgSlug}
              expression={schedule}
              timezone={values.timezone}
              withReading
            />
          </div>
        </div>
      </div>

      <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-4">
        <Field>
          <FieldLabel htmlFor={`${id}-timeout`}>{t("form.timeout")}</FieldLabel>
          <Input
            {...field("timeout")}
            numeric="decimal"
            required
            min={1}
            max={1440}
          />
          <FieldDescription>{t("form.timeoutHint")}</FieldDescription>
        </Field>
        <Field>
          <FieldLabel htmlFor={`${id}-grace`}>{t("form.grace")}</FieldLabel>
          <Input
            {...field("grace")}
            numeric="decimal"
            required
            min={1}
            max={1440}
          />
          <FieldDescription>{t("form.graceHint")}</FieldDescription>
        </Field>
        <Field>
          <FieldLabel htmlFor={`${id}-failures`}>
            {t("form.failures")}
          </FieldLabel>
          <Input {...field("failures")} numeric required min={1} max={100} />
          <FieldDescription>{t("form.failuresHint")}</FieldDescription>
        </Field>
        <Field>
          <FieldLabel htmlFor={`${id}-recoveries`}>
            {t("form.recoveries")}
          </FieldLabel>
          <Input {...field("recoveries")} numeric required min={1} max={100} />
          <FieldDescription>{t("form.recoveriesHint")}</FieldDescription>
        </Field>
      </div>

      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      <Button
        type="submit"
        className="self-end"
        loading={pending}
        disabled={target !== "image" && appId === ""}
      >
        {job ? t("common:save") : t("form.create")}
      </Button>
    </form>
  )
}

/** The next five planned times, computed by the API that will start them. */
export function NextRuns({
  orgSlug,
  expression,
  timezone,
  withReading = false,
}: {
  orgSlug: string
  expression: string
  timezone: string
  withReading?: boolean
}): React.JSX.Element {
  const { t, i18n } = useTranslation("crons")
  const preview = useCronPreview(orgSlug, expression, timezone)
  const reading = withReading ? describeCrontab(expression, t) : null
  return (
    <div
      aria-live="polite"
      aria-busy={preview.isFetching}
      className="flex flex-col gap-1.5 rounded-xl bg-panel p-3 text-sm"
    >
      {reading ? <p className="font-medium">{reading}</p> : null}
      {preview.error ? (
        <p className="text-destructive">
          {preview.error.status === 400
            ? t("form.scheduleInvalid")
            : t("form.previewError")}
        </p>
      ) : preview.data ? (
        <ol className="flex flex-col gap-1 text-muted-foreground tabular-nums">
          {preview.data.map((instant) => (
            <li key={instant}>
              <time dateTime={instant}>
                {new Intl.DateTimeFormat(i18n.language, {
                  weekday: "short",
                  day: "numeric",
                  month: "short",
                  hour: "2-digit",
                  minute: "2-digit",
                  timeZoneName: "short",
                  timeZone: timezone,
                }).format(new Date(instant))}
              </time>
            </li>
          ))}
        </ol>
      ) : (
        <div className="flex flex-col gap-1">
          {[0, 1, 2, 3, 4].map((row) => (
            <div key={row} className="h-5 w-48 skeleton-surface rounded" />
          ))}
        </div>
      )}
    </div>
  )
}
