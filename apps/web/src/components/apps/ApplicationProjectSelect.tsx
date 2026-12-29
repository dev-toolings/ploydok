// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { useTranslation } from "react-i18next"
import { Button } from "@workspace/ui/components/button"
import { Label } from "@workspace/ui/components/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@workspace/ui/components/select"
import { useApplicationProjects } from "../../lib/application-projects"

interface ApplicationProjectSelectProps {
  organizationId: string
  value?: string
  environmentId?: string
  onEnvironmentChange: (value: string) => void
  onChange: (value: string) => void
  disabled?: boolean
}

export function ApplicationProjectSelect({
  organizationId,
  value,
  environmentId,
  onEnvironmentChange,
  onChange,
  disabled,
}: ApplicationProjectSelectProps): React.JSX.Element {
  const { t } = useTranslation("apps")
  const id = React.useId()
  const { data, isLoading, isFetching, error, refetch } =
    useApplicationProjects(organizationId)
  const selected = data?.projects.find((project) => project.id === value)
  const environments = selected?.environments ?? []
  const missingEnvironment =
    environmentId && !environments.some((env) => env.id === environmentId)
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <Label htmlFor={id}>{t("projects.field")}</Label>
      <Select
        value={value || "unassigned"}
        onValueChange={(next) => {
          onChange(next === "unassigned" ? "" : next)
          onEnvironmentChange("")
        }}
        disabled={disabled || isLoading}
      >
        <SelectTrigger
          id={id}
          aria-busy={isLoading}
          className="[&>span]:truncate"
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent className="max-w-[var(--radix-select-trigger-width)]">
          <SelectItem value="unassigned">{t("projects.unassigned")}</SelectItem>
          {value && !selected && (
            <SelectItem disabled value={value}>
              {isLoading ? t("common:loading") : t("common:unavailable")}
            </SelectItem>
          )}
          {data?.projects.map((project) => (
            <SelectItem
              key={project.id}
              value={project.id}
              className="break-all"
            >
              {project.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {value && (environments.length > 0 || environmentId) && (
        <>
          <Label htmlFor={id + "-environment"}>{t("environments.label")}</Label>
          <Select
            value={environmentId || "production"}
            onValueChange={(next) =>
              onEnvironmentChange(next === "production" ? "" : next)
            }
            disabled={disabled || isLoading || !selected}
          >
            <SelectTrigger
              id={id + "-environment"}
              className="[&>span]:truncate"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent className="max-w-[var(--radix-select-trigger-width)]">
              <SelectItem value="production">
                {t("environments.production")}
              </SelectItem>
              {missingEnvironment && (
                <SelectItem disabled value={environmentId}>
                  {isLoading ? t("common:loading") : t("common:unavailable")}
                </SelectItem>
              )}
              {environments.map((env) => (
                <SelectItem key={env.id} value={env.id} className="break-all">
                  {env.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </>
      )}
      {error && (
        <div
          role="alert"
          className="flex items-center gap-2 text-sm text-destructive"
        >
          {t("create.loadProjectsFailed", { message: error.message })}
          <Button
            type="button"
            size="sm"
            variant="outline"
            loading={isFetching}
            onClick={() => void refetch()}
          >
            {t("common:retry")}
          </Button>
        </div>
      )}
    </div>
  )
}
