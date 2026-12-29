// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { useTranslation } from "react-i18next"
import { githubWebhookUrl } from "@ploydok/shared"
import { Input } from "@workspace/ui/components/input"
import { Label } from "@workspace/ui/components/label"
import { apiBaseUrl } from "../../../lib/api/base"

type Mode = "public" | "private"

export function useGitHubWebhook() {
  const [origin, setOrigin] = React.useState<string>()
  const [selection, select] = React.useState<Mode>()
  const [custom, setCustom] = React.useState("")
  React.useEffect(() => {
    setOrigin(new URL(apiBaseUrl(), window.location.origin).origin)
  }, [])

  const instance = githubWebhookUrl(origin ?? "")
  const mode = selection ?? (instance ? "public" : "private")
  const endpoint = mode === "public" ? instance : githubWebhookUrl(custom)
  const invalid = mode === "private" && custom.trim() !== "" && !endpoint
  return {
    origin,
    mode,
    select,
    custom,
    setCustom,
    endpoint,
    invalid,
    instance,
    valid: !!origin && !invalid && (mode === "private" || !!instance),
  }
}

export function GitHubWebhookField({
  state,
  disabled,
}: {
  state: ReturnType<typeof useGitHubWebhook>
  disabled: boolean
}): React.JSX.Element | null {
  const { t } = useTranslation("settings")
  const id = React.useId()
  const hint = id + "-hint"
  if (!state.origin) return null
  return (
    <fieldset className="w-full max-w-lg min-w-0 space-y-2" disabled={disabled}>
      <legend className="text-sm font-medium">
        {t("github.delivery.title")}
      </legend>
      <div className="flex flex-wrap gap-2">
        {(["public", "private"] as const).map((mode) => (
          <label
            key={mode}
            className="flex min-h-10 cursor-pointer items-center gap-2 rounded-lg border px-3 text-sm has-checked:border-primary has-checked:bg-primary/5 has-disabled:cursor-not-allowed has-disabled:opacity-60"
          >
            <input
              type="radio"
              name={id}
              value={mode}
              checked={state.mode === mode}
              disabled={mode === "public" && !state.instance}
              onChange={() => state.select(mode)}
              className="accent-primary"
            />
            {t(
              mode === "public"
                ? "github.delivery.public"
                : "github.delivery.private"
            )}
          </label>
        ))}
      </div>
      {state.mode === "private" && (
        <>
          <p className="text-xs text-muted-foreground">
            {t(
              state.instance
                ? "github.delivery.privateHint"
                : "github.delivery.localHint"
            )}
          </p>
          <Label htmlFor={id}>{t("github.delivery.custom")}</Label>
          <Input
            id={id}
            type="url"
            inputMode="url"
            autoComplete="off"
            spellCheck={false}
            value={state.custom}
            onChange={(event) => state.setCustom(event.target.value)}
            placeholder={t("github.delivery.placeholder")}
            aria-describedby={hint}
            aria-invalid={state.invalid}
          />
        </>
      )}
      <p
        id={hint}
        aria-live="polite"
        className={
          state.invalid
            ? "text-xs text-destructive"
            : "text-xs text-muted-foreground"
        }
      >
        {state.invalid ? (
          t("github.delivery.invalid")
        ) : state.endpoint ? (
          <>
            {t("github.delivery.automatic")}{" "}
            <code className="break-all">{state.endpoint}</code>
          </>
        ) : (
          t("github.delivery.manual")
        )}
      </p>
    </fieldset>
  )
}
