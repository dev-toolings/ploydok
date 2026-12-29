// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { RiFileCopyLine, RiTerminalLine } from "@remixicon/react"
import { useTranslation } from "react-i18next"
import { Button } from "@workspace/ui/components/button"
import { Input } from "@workspace/ui/components/input"
import { Label } from "@workspace/ui/components/label"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "../../i18n/dialog"
import { useCreateCliToken } from "../../../lib/api-tokens"
import { copyToClipboard, notifyCopyFailed } from "../../../lib/clipboard"

export function CliTokenDialog(): React.JSX.Element {
  const { t } = useTranslation("settings")
  const [open, setOpen] = React.useState(false)
  const [name, setName] = React.useState("")
  const [consent, setConsent] = React.useState(false)
  const [copied, setCopied] = React.useState(false)
  const [copying, setCopying] = React.useState(false)
  const token = React.useRef<string | null>(null)
  const create = useCreateCliToken((value) => {
    // Ignore a response delivered after navigation.
    if (token.current !== null) token.current = value
  })

  React.useEffect(() => {
    token.current = ""
    return () => {
      token.current = null
    }
  }, [])

  function close() {
    if (create.isPending) return
    token.current = ""
    create.reset()
    setCopied(false)
    setName("")
    setConsent(false)
    setOpen(false)
  }

  async function copy() {
    if (!token.current) return
    setCopying(true)
    try {
      await copyToClipboard(token.current)
      if (token.current) setCopied(true)
    } catch {
      notifyCopyFailed()
    } finally {
      setCopying(false)
    }
  }

  const valid = consent && !!name.trim()
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => (next ? setOpen(true) : close())}
    >
      <DialogTrigger asChild>
        <Button size="sm" variant="outline">
          <RiTerminalLine />
          {t("apiTokens.cli.new")}
        </Button>
      </DialogTrigger>
      <DialogContent showCloseButton={!create.isPending}>
        {create.isSuccess ? (
          <>
            <DialogHeader>
              <DialogTitle>{t("apiTokens.cli.created")}</DialogTitle>
              <DialogDescription>{t("apiTokens.cli.once")}</DialogDescription>
            </DialogHeader>
            <div
              className="rounded-md border px-3 py-2 font-mono"
              aria-hidden="true"
            >
              ••••••••••••••••
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={close}>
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
        ) : (
          <form
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault()
              if (valid && !create.isPending) create.mutate(name.trim())
            }}
          >
            <DialogHeader>
              <DialogTitle>{t("apiTokens.cli.title")}</DialogTitle>
              <DialogDescription>{t("apiTokens.cli.access")}</DialogDescription>
            </DialogHeader>
            <div className="space-y-2">
              <Label htmlFor="cli-token-name">{t("apiTokens.form.name")}</Label>
              <Input
                id="cli-token-name"
                required
                maxLength={255}
                value={name}
                disabled={create.isPending}
                onChange={(event) => setName(event.target.value)}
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
                onClick={close}
              >
                {t("common:cancel")}
              </Button>
              <Button
                type="submit"
                disabled={!valid}
                loading={create.isPending}
              >
                {t("apiTokens.cli.create")}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  )
}
