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
  HealthcheckPathSchema,
  HealthcheckPortSchema,
  NIXPACKS_SUPPORTED_PHP_VERSIONS_LABEL,
  RuntimePortSchema,
} from "@ploydok/shared"
import { useUpdateAppSettings } from "../../lib/apps-mutations"
import { getBuildPresets } from "../../lib/build-presets"
import { blankToNull } from "../../lib/apps/transforms"
import { ReadOnlyValue } from "./ReadOnlyValue"
import type { Stack } from "@ploydok/shared"
import type { AppDetail, AppSettingsPatch } from "../../lib/apps"

type StringPatchKey = Exclude<
  keyof AppSettingsPatch,
  | "runtimePort"
  | "healthcheckPort"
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
  isStatic: boolean,
  t: (key: string) => string
): Array<FieldDef> {
  const buildMethodOptions: Array<FieldOption> = [
    { value: "auto", label: t("create.auto") },
    { value: "dockerfile", label: t("create.dockerfile") },
    { value: "nixpacks", label: t("create.nixpacks") },
    { value: "static", label: t("create.staticSite") },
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

  if (isStatic) {
    return [
      ...base,
      {
        key: "nodeVersion",
        label: "Node version",
        placeholder: placeholders.nodeVersion,
        mono: true,
      },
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
      {
        key: "staticOutputDir",
        label: t("create.outputDir"),
        placeholder: placeholders.staticOutputDir,
        mono: true,
      },
    ]
  }

  return [
    ...base,
    {
      key: "dockerfilePath",
      label: "Dockerfile path",
      placeholder: placeholders.dockerfilePath,
      mono: true,
    },
    {
      key: "nixpacksConfigPath",
      label: "Nixpacks config",
      placeholder: placeholders.nixpacksConfigPath,
      mono: true,
    },
    {
      key: "nodeVersion",
      label: "Node version",
      placeholder: placeholders.nodeVersion,
      mono: true,
    },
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
    {
      key: "startCommand",
      label: t("create.startCommand"),
      placeholder: placeholders.startCommand,
      mono: true,
    },
    {
      key: "healthcheckPath",
      label: t("build.healthcheckPath"),
      placeholder: placeholders.healthcheckPath,
      mono: true,
    },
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
  const isStatic = selectedBuildMethod === "static"
  const showStopGrace =
    !isStatic &&
    selectedBuildMethod !== "compose" &&
    formData.runtime?.runtimeMode === "swarm"
  const invalidGrace =
    showStopGrace &&
    !graceSchema.safeParse(formData.runtime?.stopGracePeriodS).success
  const invalidReplicas =
    !isStatic && !replicasSchema.safeParse(formData.runtime?.replicas).success
  const fields = React.useMemo(
    () => buildFields(placeholders, isStatic, t),
    [isStatic, placeholders, t]
  )
  const showPhpNixpacksSupport =
    Boolean(detectedStack && PHP_STACKS.has(detectedStack)) &&
    (selectedBuildMethod === "auto" ||
      selectedBuildMethod === "nixpacks" ||
      selectedBuildMethod == null)

  React.useEffect(() => {
    setFormData(formDataFromApp(app))
  }, [app])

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
      const { stopGracePeriodS, ...runtime } = formData.runtime ?? {}
      await update.mutateAsync({
        ...formData,
        runtime: isStatic
          ? undefined
          : { ...runtime, ...(showStopGrace && { stopGracePeriodS }) },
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
            <NumberField
              inputId="setting-runtime-port"
              label={t("build.runtimePort")}
              placeholder={placeholders.runtimePort}
              value={formData.runtimePort ?? null}
              editing={editing}
              onChange={(value) =>
                setFormData((previous) => ({ ...previous, runtimePort: value }))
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

            <RuntimeSelectField
              inputId="setting-runtime-mode"
              label={t("build.runtimeMode")}
              value={formData.runtime?.runtimeMode ?? "swarm"}
              editing={editing}
              onChange={(value) =>
                setFormData((previous) => ({
                  ...previous,
                  runtime: {
                    ...previous.runtime,
                    runtimeMode: value as "docker" | "swarm",
                  },
                }))
              }
            />

            <NumberField
              inputId="setting-runtime-replicas"
              label={t("build.replicas")}
              error={invalidReplicas ? t("build.replicasRange") : undefined}
              schema={replicasSchema}
              placeholder="1"
              value={formData.runtime?.replicas ?? null}
              editing={editing}
              onChange={(value) =>
                setFormData((previous) => ({
                  ...previous,
                  runtime: {
                    ...previous.runtime,
                    replicas: value ?? undefined,
                  },
                }))
              }
            />

            <RuntimeSelectField
              inputId="setting-update-order"
              label={t("build.updateOrder")}
              value={formData.runtime?.updateOrder ?? "start-first"}
              editing={editing}
              options={[
                { value: "start-first", label: t("build.startFirst") },
                { value: "stop-first", label: t("build.stopFirst") },
              ]}
              onChange={(value) =>
                setFormData((previous) => ({
                  ...previous,
                  runtime: {
                    ...previous.runtime,
                    updateOrder: value as "start-first" | "stop-first",
                  },
                }))
              }
            />

            {showStopGrace ? (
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
                  setFormData((previous) => ({
                    ...previous,
                    runtime: {
                      ...previous.runtime,
                      stopGracePeriodS: value ?? undefined,
                    },
                  }))
                }
              />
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
            disabled={invalidGrace || invalidReplicas}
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
      runtimeMode: app.runtime?.runtimeMode ?? "swarm",
      replicas: app.runtime?.replicas ?? 1,
      updateOrder: app.runtime?.updateOrder ?? "start-first",
      stopGracePeriodS: app.runtime?.stopGracePeriodS ?? 10,
    },
    healthcheckPath: app.healthcheckPath,
    healthcheckPort: app.healthcheckPort,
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
          type="number"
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
  value,
  editing,
  onChange,
  options,
}: {
  inputId: string
  label: string
  value: string
  editing: boolean
  onChange: (value: string) => void
  options?: Array<FieldOption>
}): React.JSX.Element {
  const { t } = useTranslation("apps")
  const resolvedOptions =
    options ??
    (value === "docker"
      ? [
          { value: "swarm", label: t("build.swarm") },
          { value: "docker", label: t("build.dockerLegacy") },
        ]
      : [{ value: "swarm", label: t("build.swarm") }])
  const selected = resolvedOptions.find((option) => option.value === value)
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
              {resolvedOptions.map((option) => (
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
          placeholder={resolvedOptions[0]?.label ?? ""}
        />
      )}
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

