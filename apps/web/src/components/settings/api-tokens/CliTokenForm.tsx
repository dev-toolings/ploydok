// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { RiFileCopyLine } from "@remixicon/react"
import { useTranslation } from "react-i18next"
import { Button } from "@workspace/ui/components/button"
import { Input } from "@workspace/ui/components/input"
import { Label } from "@workspace/ui/components/label"
import {
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../i18n/dialog"
import { copyToClipboard, notifyCopyFailed } from "../../../lib/clipboard"
import type { useCreateCliToken } from "../../../lib/api-tokens"

export function CliTokenForm({
  name,
  onNameChange,
  create,
  onCancel,
}: {
  name: string
  onNameChange: (name: string) => void
  create: ReturnType<typeof useCreateCliToken>
  onCancel: () => void
}): React.JSX.Element {
  const { t } = useTranslation("settings")
  const [consent, setConsent] = React.useState(false)
  const valid = consent && !!name.trim()

  return (
    <form
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault()
        if (valid && !create.isPending) create.mutate(name.trim())
      }}
    >
      <p className="text-xs text-muted-foreground">
        {t("apiTokens.cli.access")}
      </p>
      <div className="space-y-1.5">
        <Label htmlFor="cli-token-name">{t("apiTokens.form.name")}</Label>
        <Input
          id="cli-token-name"
          required
          maxLength={255}
          autoComplete="off"
          value={name}
          disabled={create.isPending}
          onChange={(event) => onNameChange(event.target.value)}
        />
      </div>
      <Label className="flex items-start gap-2 leading-5">
        <input
          type="checkbox"
          className="mt-1"
          required
          checked={consent}
          disabled={create.isPending}
          onChange={(event) => setConsent(event.target.checked)}
        />
        {t("apiTokens.cli.consent")}
      </Label>
      {create.error && (
        <p role="alert" className="text-sm text-destructive">
          {create.error.status === 403
            ? t("apiTokens.cli.denied")
            : t("apiTokens.cli.failed")}
        </p>
      )}
      <DialogFooter>
        <Button
          type="button"
          variant="outline"
          disabled={create.isPending}
          onClick={onCancel}
        >
          {t("common:cancel")}
        </Button>
        <Button type="submit" disabled={!valid} loading={create.isPending}>
          {t("apiTokens.cli.create")}
        </Button>
      </DialogFooter>
    </form>
  )
}

export function CliTokenResult({
  token,
  onClose,
}: {
  token: React.RefObject<string | null>
  onClose: () => void
}): React.JSX.Element {
  const { t } = useTranslation("settings")
  const [copied, setCopied] = React.useState(false)
  const [copying, setCopying] = React.useState(false)

  async function copy(): Promise<void> {
    if (!token.current) return
    setCopying(true)
    try {
      await copyToClipboard(token.current)
      setCopied(true)
    } catch {
      notifyCopyFailed()
    } finally {
      setCopying(false)
    }
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>{t("apiTokens.cli.created")}</DialogTitle>
        <DialogDescription>{t("apiTokens.cli.once")}</DialogDescription>
      </DialogHeader>
      <div className="rounded-md border px-3 py-2 font-mono" aria-hidden="true">
        ••••••••••••••••
      </div>
      <DialogFooter>
        <Button variant="outline" onClick={onClose}>
          {t("common:close")}
        </Button>
        <Button loading={copying} onClick={copy}>
          <RiFileCopyLine />
          <span aria-live="polite">
            {copied ? t("common:copied") : t("apiTokens.cli.copy")}
          </span>
        </Button>
      </DialogFooter>
    </>
  )
}
