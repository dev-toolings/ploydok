// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { useTranslation } from "react-i18next"
import { Link } from "@tanstack/react-router"
import { Button } from "@workspace/ui/components/button"
import {
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
} from "@workspace/ui/components/field"
import { Input } from "@workspace/ui/components/input"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../i18n/dialog"
import { ApiError } from "../../lib/api/errors"
import { apiFetch } from "../../lib/api/client"
import type { TFunction } from "i18next"

function verifyErrorMessage(
  err: unknown,
  t: TFunction<["apps", "common"]>
): string {
  switch (err instanceof ApiError ? err.code : "") {
    case "SECOND_FACTOR_REQUIRED":
      return t("shell.codeRejected")
    case "totp_replayed":
      return t("shell.codeReplayed")
    case "TOTP_LOCKED":
      return t("shell.codeLocked")
    case "TOTP_SECRET_UNREADABLE":
      return t("shell.totpUnreadable")
    default:
      return err instanceof Error ? err.message : t("shell.unknownError")
  }
}

interface ShellWriteDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  onVerified: () => void
}

export function ShellWriteDialog({
  open,
  onOpenChange,
  onVerified,
}: ShellWriteDialogProps): React.JSX.Element {
  const { t } = useTranslation(["apps", "common"])
  const [code, setCode] = React.useState("")
  const [pending, setPending] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)

  function changeOpen(next: boolean): void {
    if (pending) return
    setCode("")
    setError(null)
    onOpenChange(next)
  }

  async function submit(event: React.FormEvent): Promise<void> {
    event.preventDefault()
    if (pending || code.length !== 6) return
    setError(null)
    setPending(true)
    try {
      await apiFetch("/auth/second-factor/verify", {
        method: "POST",
        headers: { "X-TOTP-Code": code },
      })
      setCode("")
      onVerified()
    } catch (err) {
      setError(
        verifyErrorMessage(err, t)
      )
    } finally {
      setPending(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogContent
        className="sm:max-w-md"
        // The terminal takes the focus once the write session is ready.
        onCloseAutoFocus={(event) => event.preventDefault()}
      >
        <form className="grid gap-4" onSubmit={(event) => void submit(event)}>
          <DialogHeader>
            <DialogTitle>{t("shell.enableWrite")}</DialogTitle>
            <DialogDescription>{t("shell.writeDescription")}</DialogDescription>
          </DialogHeader>

          <Field data-invalid={Boolean(error)}>
            <FieldLabel htmlFor="shell-totp-code">
              {t("shell.totpCode")}
            </FieldLabel>
            <Input
              id="shell-totp-code"
              name="totp-code"
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              value={code}
              aria-invalid={Boolean(error)}
              className="font-mono tracking-[0.35em]"
              placeholder="000000"
              onChange={(event) =>
                setCode(event.target.value.replace(/\D/g, "").slice(0, 6))
              }
            />
            <FieldDescription>
              {t("shell.totpHint")}{" "}
              <Link to="/settings/security/totp">{t("shell.totpSetup")}</Link>
            </FieldDescription>
            <FieldError>{error}</FieldError>
          </Field>

          <DialogFooter>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={pending}
              onClick={() => changeOpen(false)}
            >
              {t("common:cancel")}
            </Button>
            <Button
              type="submit"
              size="sm"
              loading={pending}
              disabled={code.length !== 6}
            >
              {t("shell.enableWrite")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
