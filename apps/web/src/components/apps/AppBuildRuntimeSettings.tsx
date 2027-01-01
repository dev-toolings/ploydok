// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { useTranslation } from "react-i18next"
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@workspace/ui/components/card"
import { Button } from "@workspace/ui/components/button"
import { Input } from "@workspace/ui/components/input"
import { Label } from "@workspace/ui/components/label"
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@workspace/ui/components/select"
import {
  Alert,
  AlertDescription,
  AlertTitle,
} from "@workspace/ui/components/alert"
import { Switch } from "@workspace/ui/components/switch"
import { cn } from "@workspace/ui/lib/utils"
import {
  AppRuntimeSettingsSchema,
  CommandSchema,
  FailureActionSchema,
  HealthcheckIntervalSchema,
  HealthcheckPathSchema,
  HealthcheckPortSchema,
  HealthcheckRetriesSchema,
  HealthcheckStartPeriodSchema,
  HealthcheckTimeoutSchema,
  NIXPACKS_SUPPORTED_PHP_VERSIONS_LABEL,
  RuntimePortSchema,
} from "@ploydok/shared"
import { useUpdateAppSettings } from "../../lib/apps-mutations"
import { getBuildPresets } from "../../lib/build-presets"
import { blankToNull } from "../../lib/apps/transforms"
import { ReadOnlyValue } from "./ReadOnlyValue"
import type { Stack } from "@ploydok/shared"
import type { AppDetail, AppSettingsPatch } from "../../lib/apps"

type TimingKey =
  | "healthcheckStartPeriodS"
  | "healthcheckIntervalS"
  | "healthcheckTimeoutS"
  | "healthcheckRetries"

type StringPatchKey = Exclude<
  keyof AppSettingsPatch,
  | "runtimePort"
  | "healthcheckPort"
  | TimingKey
  | "autoDeployEnabled"
  | "postCommitStatus"
  | "coalescePushes"
  | "deployOnTag"
  | "tagPattern"
  | "hooksPreDeploy"
  | "hooksPostDeploy"
  | "hooksTimeoutS"
  | "staticSpaFallback"
>

interface FieldOption {
  value: string
  label: string
}

interface FieldDef {
  key: StringPatchKey
  label: string
  placeholder: string
  hint?: string
  mono?: boolean
  options?: Array<FieldOption>
}

interface BuildRuntimePlaceholders {
  branch: string
  rootDir: string
  buildMethod: string
  dockerfilePath: string
  nixpacksConfigPath: string
  nodeVersion: string
  installCommand: string
  buildCommand: string
  startCommand: string
  staticOutputDir: string
  healthcheckPath: string
  runtimePort: string
  healthcheckPort: string
}

const PHP_STACKS = new Set<Stack>(["laravel", "symfony", "php"])
const replicasSchema = AppRuntimeSettingsSchema.shape.replicas.removeDefault()
const graceSchema =
  AppRuntimeSettingsSchema.shape.stopGracePeriodS.removeDefault()
const delaySchema = AppRuntimeSettingsSchema.shape.updateDelayS.removeDefault()

const TIMING_FIELDS: Array<{
  key: TimingKey
  label: string
  hint?: string
  schema: typeof RuntimePortSchema
}> = [
  {
    key: "healthcheckStartPeriodS",
    label: "build.startPeriod",
    hint: "build.startPeriodHint",
    schema: HealthcheckStartPeriodSchema,
  },
  {
    key: "healthcheckIntervalS",
    label: "build.healthInterval",
    schema: HealthcheckIntervalSchema,
  },
  {
    key: "healthcheckTimeoutS",
    label: "build.healthTimeout",
    schema: HealthcheckTimeoutSchema,
  },
  {
    key: "healthcheckRetries",
    label: "build.healthRetries",
    schema: HealthcheckRetriesSchema,
  },
]

function getBuildRuntimePlaceholders(
  stack: Stack | undefined,
  buildMethod: string | undefined,
  frameworkPreset?: string | null
): BuildRuntimePlaceholders {
  const presets = getBuildPresets()
  const preset =
    presets.find((candidate) => candidate.id === frameworkPreset) ??
    presets.find((candidate) =>
      buildMethod === "static"
        ? candidate.id === "static"
        : candidate.stack === stack || candidate.id === stack
    )
  const defaults = preset?.defaults
  const empty = ""
  return {
    branch: "main",
    rootDir: "/",
    buildMethod: buildMethod ?? defaults?.buildMethod ?? "auto",
    dockerfilePath: "Dockerfile",
    nixpacksConfigPath: "nixpacks.toml",
    nodeVersion: "22",
    installCommand: defaults?.installCommand ?? empty,
    buildCommand: defaults?.buildCommand ?? empty,
    startCommand: defaults?.startCommand ?? empty,
    staticOutputDir: defaults?.outputDirectory ?? empty,
    healthcheckPath: defaults?.healthcheck.path ?? "/",
    runtimePort:
      defaults?.port === null || defaults?.port === undefined
        ? empty
        : String(defaults.port),
    healthcheckPort:
      defaults?.healthcheck.port === null ||
      defaults?.healthcheck.port === undefined
        ? empty
        : String(defaults.healthcheck.port),
  }
}

function buildFields(
  placeholders: BuildRuntimePlaceholders,
  buildMethod: string,
  t: (key: string) => string
): Array<FieldDef> {
  const buildMethodOptions: Array<FieldOption> = [
    { value: "auto", label: t("create.auto") },
    { value: "dockerfile", label: t("create.dockerfile") },
    { value: "nixpacks", label: t("create.nixpacks") },
    { value: "railpack", label: t("create.railpack") },
    { value: "static", label: t("create.staticSite") },
    { value: "compose", label: t("create.compose") },
  ]
  const base: Array<FieldDef> = [
    {
      key: "branch",
      label: t("create.branch"),
      placeholder: placeholders.branch,
    },
    {
      key: "rootDir",
      label: t("create.rootDir"),
      placeholder: placeholders.rootDir,
      mono: true,
    },
    {
      key: "buildMethod",
      label: t("create.buildMethod"),
      placeholder: placeholders.buildMethod,
      hint: t("build.buildMethodHint"),
      mono: true,
      options: buildMethodOptions,
    },
  ]

  // Only the settings the selected method reads: a Dockerfile build ignores
  // Nixpacks options, and a Compose file carries its own commands and checks.
  if (buildMethod === "compose") return base

  const commands: Array<FieldDef> = [
    {
      key: "installCommand",
      label: t("create.installCommand"),
      placeholder: placeholders.installCommand,
      mono: true,
    },
    {
      key: "buildCommand",
      label: t("create.buildCommand"),
      placeholder: placeholders.buildCommand,
      mono: true,
    },
  ]
  if (buildMethod === "static") {
    return [
      ...base,
      ...commands,
      {
        key: "staticOutputDir",
        label: t("create.outputDir"),
        placeholder: placeholders.staticOutputDir,
        mono: true,
      },
    ]
  }

  const dockerfile: Array<FieldDef> = [
    {
      key: "dockerfilePath",
      label: t("build.dockerfilePath"),
      placeholder: placeholders.dockerfilePath,
      mono: true,
    },
  ]
  const nixpacks: Array<FieldDef> = [
    {
      key: "nixpacksConfigPath",
      label: t("build.nixpacksConfig"),
      placeholder: placeholders.nixpacksConfigPath,
      mono: true,
    },
    {
      key: "nodeVersion",
      label: t("build.nodeVersion"),
      placeholder: placeholders.nodeVersion,
      mono: true,
    },
    ...commands,
    {
      key: "startCommand",
      label: t("create.startCommand"),
      placeholder: placeholders.startCommand,
      mono: true,
    },
  ]
  if (buildMethod === "railpack") {
    return [
      ...base,
      {
        key: "nodeVersion",
        label: t("build.nodeVersion"),
        placeholder: placeholders.nodeVersion,
        mono: true,
      },
      ...commands,
      {
        key: "startCommand",
        label: t("create.startCommand"),
        placeholder: placeholders.startCommand,
        mono: true,
      },
    ]
  }
  return [
    ...base,
    ...(buildMethod === "nixpacks" ? [] : dockerfile),
    ...(buildMethod === "dockerfile" ? [] : nixpacks),
  ]
}

export function AppBuildRuntimeSettings({
  app,
}: {
  app: AppDetail
}): React.JSX.Element {
  const { t } = useTranslation(["apps", "common"])
  const update = useUpdateAppSettings(app.id)
  const detectedStack = app.frameworkDetection?.stack as Stack | undefined
  const placeholders = React.useMemo(
    () =>
      getBuildRuntimePlaceholders(
        detectedStack,
        app.buildMethod,
        app.frameworkPreset
      ),
    [app.buildMethod, app.frameworkPreset, detectedStack]
  )
  const [editing, setEditing] = React.useState(false)
  const [formError, setFormError] = React.useState<string | null>(null)
  const [formData, setFormData] = React.useState<AppSettingsPatch>(() =>
    formDataFromApp(app)
  )
  const selectedBuildMethod = formData.buildMethod ?? app.buildMethod
  const isImage = app.gitProvider === "image"
  const isStatic = selectedBuildMethod === "static"
  // One container described by these settings, unlike a Compose stack.
  const isContainer = !isStatic && selectedBuildMethod !== "compose"
  const invalidTimings = isContainer
    ? TIMING_FIELDS.filter(
        ({ key, schema }) => !schema.safeParse(formData[key]).success
      ).map(({ key }) => key)
    : []
  const invalidDelay =
    isContainer &&
    !delaySchema.safeParse(formData.runtime?.updateDelayS).success
  const invalidGrace =
    isContainer &&
    !graceSchema.safeParse(formData.runtime?.stopGracePeriodS).success
  const invalidReplicas =
    !isStatic && !replicasSchema.safeParse(formData.runtime?.replicas).success
  const fields = React.useMemo(
    () =>
      isImage
        ? []
        : buildFields(
            placeholders,
            selectedBuildMethod === "docker"
              ? "dockerfile"
              : (selectedBuildMethod ?? "auto"),
            t
          ),
    [isImage, placeholders, selectedBuildMethod, t]
  )
  const showPhpNixpacksSupport =
    Boolean(detectedStack && PHP_STACKS.has(detectedStack)) &&
    (selectedBuildMethod === "auto" ||
      selectedBuildMethod === "nixpacks" ||
      selectedBuildMethod == null)

  React.useEffect(() => {
    setFormData(formDataFromApp(app))
  }, [app])

  const setRuntime = (patch: NonNullable<AppSettingsPatch["runtime"]>): void =>
    setFormData((previous) => ({
      ...previous,
      runtime: { ...previous.runtime, ...patch },
    }))

  const resetForm = (): void => {
    setFormData(formDataFromApp(app))
  }

  const handleCancel = (): void => {
    setEditing(false)
    setFormError(null)
    resetForm()
  }

  const handleSave = async (): Promise<void> => {
    setFormError(null)
    if (!isValidSettingsPatch(formData)) {
      setFormError(t("build.invalidSettings"))
      return
    }
    try {
      const { replicas, ...rollout } = formData.runtime ?? {}
      await update.mutateAsync({
        ...formData,
        runtime: isStatic
          ? undefined
          : { replicas, ...(isContainer && rollout) },
      })
      setEditing(false)
    } catch (err) {
      setFormError(err instanceof Error ? err.message : t("build.saveFailed"))
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("build.title")}</CardTitle>
        <CardDescription>{t("build.description")}</CardDescription>
        <CardAction>
          {!editing ? (
            <Button
              size="sm"
              variant="outline"
              onClick={() => setEditing(true)}
            >
              {t("common:edit")}
            </Button>
          ) : null}
        </CardAction>
      </CardHeader>

      <CardContent className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {showPhpNixpacksSupport ? (
          <Alert className="md:col-span-2 xl:col-span-3">
            <AlertTitle>{t("build.phpSupport")}</AlertTitle>
            <AlertDescription>
              {t("build.phpSupportBody", {
                versions: NIXPACKS_SUPPORTED_PHP_VERSIONS_LABEL,
              })}
            </AlertDescription>
          </Alert>
        ) : null}

        {app.frameworkDetection ? (
          <p className="text-xs text-muted-foreground md:col-span-2 xl:col-span-3">
            {t("build.frameworkDetectionAtCreation")}:{" "}
            {app.frameworkDetection.framework ?? app.frameworkDetection.stack}
          </p>
        ) : null}

        {fields.map((field) => (
          <SettingsField
            key={field.key}
            field={field}
            value={String(formData[field.key] ?? "")}
            editing={editing}
            onChange={(value) =>
              setFormData((previous) => ({
                ...previous,
                [field.key]:
                  field.key === "installCommand" ||
                  field.key === "buildCommand" ||
                  field.key === "startCommand"
                    ? blankToNull(value)
                    : value || undefined,
              }))
            }
          />
        ))}

        {isStatic ? (
          <BooleanField
            inputId="setting-static-spa-fallback"
            label={t("create.spaFallback")}
            hint={t("build.spaHint")}
            checked={formData.staticSpaFallback ?? true}
            editing={editing}
            onChange={(value) =>
              setFormData((previous) => ({
                ...previous,
                staticSpaFallback: value,
              }))
            }
          />
        ) : (
          <>
            {isContainer ? (
              <>
                <NumberField
                  inputId="setting-runtime-port"
                  label={t("build.runtimePort")}
                  placeholder={placeholders.runtimePort}
                  value={formData.runtimePort ?? null}
                  editing={editing}
                  onChange={(value) =>
                    setFormData((previous) => ({
                      ...previous,
                      runtimePort: value,
                    }))
                  }
                />

                <SettingsField
                  field={{
                    key: "healthcheckPath",
                    label: t("build.healthcheckPath"),
                    placeholder: placeholders.healthcheckPath,
                    mono: true,
                  }}
                  value={formData.healthcheckPath ?? ""}
                  editing={editing}
                  onChange={(value) =>
                    setFormData((previous) => ({
                      ...previous,
                      healthcheckPath: value || undefined,
                    }))
                  }
                />

                <NumberField
                  inputId="setting-healthcheck-port"
                  label={t("build.healthcheckPort")}
                  hint={t("build.healthcheckPortHint")}
                  placeholder={placeholders.healthcheckPort}
                  value={formData.healthcheckPort ?? null}
                  editing={editing}
                  onChange={(value) =>
                    setFormData((previous) => ({
                      ...previous,
                      healthcheckPort: value,
                    }))
                  }
                />

                {TIMING_FIELDS.map(({ key, label, hint, schema }) => (
                  <NumberField
                    key={key}
                    inputId={`setting-${key}`}
                    label={t(label)}
                    hint={hint ? t(hint) : undefined}
                    error={
                      invalidTimings.includes(key)
                        ? t("build.numberRange", {
                            min: schema.minValue,
                            max: schema.maxValue,
                          })
                        : undefined
                    }
                    schema={schema}
                    placeholder=""
                    value={formData[key] ?? null}
                    editing={editing}
                    onChange={(value) =>
                      setFormData((previous) => ({ ...previous, [key]: value }))
                    }
                  />
                ))}
              </>
            ) : null}

            <NumberField
              inputId="setting-runtime-replicas"
              label={t("build.replicas")}
              error={invalidReplicas ? t("build.replicasRange") : undefined}
              schema={replicasSchema}
              placeholder="1"
              value={formData.runtime?.replicas ?? null}
              editing={editing}
              onChange={(value) => setRuntime({ replicas: value ?? undefined })}
            />

            {isContainer ? (
              <>
                <RuntimeSelectField
                  inputId="setting-update-order"
                  label={t("build.updateOrder")}
                  hint={t("build.updateOrderHint")}
                  value={formData.runtime?.updateOrder ?? "start-first"}
                  editing={editing}
                  options={[
                    { value: "start-first", label: t("build.startFirst") },
                    { value: "stop-first", label: t("build.stopFirst") },
                  ]}
                  onChange={(value) =>
                    setRuntime({
                      updateOrder: value as "start-first" | "stop-first",
                    })
                  }
                />

                <NumberField
                  inputId="setting-update-delay"
                  label={t("build.updateDelay")}
                  hint={t("build.updateDelayHint")}
                  error={
                    invalidDelay
                      ? t("build.numberRange", {
                          min: delaySchema.minValue,
                          max: delaySchema.maxValue,
                        })
                      : undefined
                  }
                  schema={delaySchema}
                  placeholder="10"
                  value={formData.runtime?.updateDelayS ?? null}
                  editing={editing}
                  onChange={(value) =>
                    setRuntime({ updateDelayS: value ?? undefined })
                  }
                />

                <RuntimeSelectField
                  inputId="setting-failure-action"
                  label={t("build.failureAction")}
                  value={formData.runtime?.failureAction ?? "rollback"}
                  editing={editing}
                  options={[
                    { value: "rollback", label: t("build.failureRollback") },
                    { value: "pause", label: t("build.failurePause") },
                    { value: "continue", label: t("build.failureContinue") },
                  ]}
                  onChange={(value) =>
                    setRuntime({
                      failureAction: FailureActionSchema.parse(value),
                    })
                  }
                />

                <NumberField
                  inputId="setting-stop-grace"
                  label={t("build.stopGracePeriod")}
                  hint={t("build.stopGraceHint")}
                  error={invalidGrace ? t("build.stopGraceRange") : undefined}
                  schema={graceSchema}
                  placeholder="10"
                  value={formData.runtime?.stopGracePeriodS ?? null}
                  editing={editing}
                  onChange={(value) =>
                    setRuntime({ stopGracePeriodS: value ?? undefined })
                  }
                />
              </>
            ) : null}
          </>
        )}

        {formError ? (
          <Alert variant="destructive" className="md:col-span-2 xl:col-span-3">
            <AlertTitle>{t("build.couldNotSave")}</AlertTitle>
            <AlertDescription>{formError}</AlertDescription>
          </Alert>
        ) : null}
      </CardContent>

      {editing ? (
        <CardFooter className="justify-end gap-2">
          <Button
            size="sm"
            variant="ghost"
            onClick={handleCancel}
            disabled={update.isPending}
          >
            {t("common:cancel")}
          </Button>
          <Button
            size="sm"
            onClick={() => void handleSave()}
            disabled={
              invalidGrace ||
              invalidReplicas ||
              invalidDelay ||
              invalidTimings.length > 0
            }
            loading={update.isPending}
          >
            {update.isPending ? t("common:saving") : t("common:save")}
          </Button>
        </CardFooter>
      ) : null}
    </Card>
  )
}

function formDataFromApp(app: AppDetail): AppSettingsPatch {
  return {
    branch: app.branch,
    rootDir: app.rootDir,
    dockerfilePath: app.dockerfilePath,
    nixpacksConfigPath: app.nixpacksConfigPath,
    nodeVersion: app.nodeVersion,
    installCommand: app.installCommand,
    buildCommand: app.buildCommand,
    startCommand: app.startCommand,
    buildMethod: app.buildMethod,
    staticOutputDir: app.staticOutputDir,
    staticSpaFallback: app.staticSpaFallback ?? true,
    runtimePort: app.runtimePort,
    runtime: {
      replicas: app.runtime?.replicas ?? 1,
      updateOrder: app.runtime?.updateOrder ?? "start-first",
      updateDelayS: app.runtime?.updateDelayS ?? 10,
      failureAction: app.runtime?.failureAction ?? "rollback",
      stopGracePeriodS: app.runtime?.stopGracePeriodS ?? 10,
    },
    healthcheckPath: app.healthcheckPath,
    healthcheckPort: app.healthcheckPort,
    healthcheckStartPeriodS: app.healthcheckStartPeriodS || 30,
    healthcheckIntervalS: app.healthcheckIntervalS ?? 5,
    healthcheckTimeoutS: app.healthcheckTimeoutS ?? 3,
    healthcheckRetries: app.healthcheckRetries ?? 6,
  }
}

function isValidSettingsPatch(formData: AppSettingsPatch): boolean {
  for (const value of [
    formData.installCommand,
    formData.buildCommand,
    formData.startCommand,
  ]) {
    if (
      value !== undefined &&
      !CommandSchema.safeParse(blankToNull(value)).success
    ) {
      return false
    }
  }

  const healthcheckPath = blankToNull(formData.healthcheckPath)
  if (
    healthcheckPath !== null &&
    healthcheckPath !== undefined &&
    !HealthcheckPathSchema.safeParse(healthcheckPath).success
  ) {
    return false
  }

  for (const [value, schema] of [
    [formData.runtimePort, RuntimePortSchema],
    [formData.healthcheckPort, HealthcheckPortSchema],
  ] as const) {
    if (value === null || value === undefined) continue
    if (!schema.safeParse(value).success) return false
  }

  return true
}

function SettingsField({
  field,
  value,
  editing,
  onChange,
}: {
  field: FieldDef
  value: string
  editing: boolean
  onChange: (value: string) => void
}): React.JSX.Element {
  const inputId = `setting-${field.key}`
  const displayValue = getFieldDisplayValue(field, value)
  const normalizedValue = normalizeFieldValue(field, value)
  const hasUnsupportedValue =
    Boolean(value) &&
    Boolean(field.options) &&
    !field.options?.some((option) => option.value === normalizedValue)

  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={inputId}>{field.label}</Label>
      {editing && field.options && !hasUnsupportedValue ? (
        <Select value={normalizedValue} onValueChange={onChange}>
          <SelectTrigger
            id={inputId}
            className={cn(field.mono && "font-mono")}
            aria-label={field.label}
          >
            <SelectValue placeholder={field.placeholder} />
          </SelectTrigger>
          <SelectContent>
            <SelectGroup>
              {field.options.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
      ) : editing ? (
        <Input
          id={inputId}
          type="text"
          value={value}
          placeholder={field.placeholder}
          maxLength={
            field.key === "installCommand" ||
            field.key === "buildCommand" ||
            field.key === "startCommand"
              ? 2000
              : undefined
          }
          className={cn(field.mono && "font-mono")}
          onChange={(event) => onChange(event.target.value)}
        />
      ) : (
        <ReadOnlyValue
          value={displayValue}
          placeholder={field.placeholder}
          mono={field.mono}
        />
      )}
      {field.hint ? (
        <p className="text-xs text-muted-foreground">{field.hint}</p>
      ) : null}
    </div>
  )
}

function normalizeFieldValue(field: FieldDef, value: string): string {
  if (field.key === "buildMethod") {
    if (!value) return "auto"
    return value === "docker" ? "dockerfile" : value
  }
  return value
}

function getFieldDisplayValue(field: FieldDef, value: string): string {
  const normalizedValue = normalizeFieldValue(field, value)
  return (
    field.options?.find((option) => option.value === normalizedValue)?.label ??
    value
  )
}

function NumberField({
  inputId,
  label,
  hint,
  error,
  schema = RuntimePortSchema,
  placeholder,
  value,
  editing,
  onChange,
}: {
  inputId: string
  label: string
  hint?: string
  error?: string
  schema?: typeof RuntimePortSchema
  placeholder: string
  value: number | null
  editing: boolean
  onChange: (value: number | null) => void
}): React.JSX.Element {
  const displayValue = value != null ? String(value) : ""
  const isPort = schema === RuntimePortSchema

  const handleChange = (raw: string): void => {
    if (raw.trim() === "") {
      onChange(null)
      return
    }
    if (!/^\d+$/.test(raw.trim())) return
    const parsed = Number(raw)
    if (
      isPort ? schema.safeParse(parsed).success : Number.isSafeInteger(parsed)
    ) {
      onChange(parsed)
    }
  }

  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={inputId}>{label}</Label>
      {editing ? (
        <Input
          id={inputId}
          numeric
          min={schema.minValue ?? undefined}
          max={schema.maxValue ?? undefined}
          aria-invalid={Boolean(error)}
          aria-describedby={hint || error ? `${inputId}-hint` : undefined}
          value={displayValue}
          placeholder={placeholder}
          className={isPort ? "font-mono" : undefined}
          onChange={(event) => handleChange(event.target.value)}
        />
      ) : (
        <ReadOnlyValue
          value={displayValue}
          placeholder={placeholder}
          mono={isPort}
        />
      )}
      {hint || error ? (
        <p
          id={`${inputId}-hint`}
          className={cn(
            "text-xs",
            error ? "text-destructive" : "text-muted-foreground"
          )}
        >
          {error ?? hint}
        </p>
      ) : null}
    </div>
  )
}

function RuntimeSelectField({
  inputId,
  label,
  hint,
  value,
  editing,
  onChange,
  options,
}: {
  inputId: string
  label: string
  hint?: string
  value: string
  editing: boolean
  onChange: (value: string) => void
  options: Array<FieldOption>
}): React.JSX.Element {
  const selected = options.find((option) => option.value === value)
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={inputId}>{label}</Label>
      {editing ? (
        <Select value={value} onValueChange={onChange}>
          <SelectTrigger id={inputId} aria-label={label}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectGroup>
              {options.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
      ) : (
        <ReadOnlyValue
          value={selected?.label ?? value}
          placeholder={options[0]?.label ?? ""}
        />
      )}
      {hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
    </div>
  )
}

function BooleanField({
  inputId,
  label,
  hint,
  checked,
  editing,
  onChange,
}: {
  inputId: string
  label: string
  hint?: string
  checked: boolean
  editing: boolean
  onChange: (value: boolean) => void
}): React.JSX.Element {
  const { t } = useTranslation("common")
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={inputId}>{label}</Label>
      {editing ? (
        <div className="flex h-10 items-center rounded-md border bg-background px-3">
          <Switch id={inputId} checked={checked} onCheckedChange={onChange} />
        </div>
      ) : (
        <ReadOnlyValue
          value={checked ? t("enabled") : t("disabled")}
          placeholder={t("enabled")}
        />
      )}
      {hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
    </div>
  )
}

