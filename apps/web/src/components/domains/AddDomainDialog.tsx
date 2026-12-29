// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { useTranslation } from "react-i18next"
import { RiArrowDownSLine } from "@remixicon/react"
import { Button } from "@workspace/ui/components/button"
import { Checkbox } from "@workspace/ui/components/checkbox"
import { Input } from "@workspace/ui/components/input"
import { Label } from "@workspace/ui/components/label"
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "../i18n/dialog"
import { CertificateValidationField } from "./CertificateValidationField"
import type { CreateDomainParams, TlsModeInput } from "../../lib/domains"

const DNS_LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
const HOSTNAME_REGEX = new RegExp(`^(?:${DNS_LABEL}\\.)+[a-z]{2,63}$`, "i")
const WILDCARD_HOSTNAME_REGEX = new RegExp(
  `^\\*\\.(?:${DNS_LABEL}\\.)+[a-z]{2,63}$`,
  "i"
)

export interface AddDomainDialogProps {
  onAdd: (params: CreateDomainParams) => Promise<unknown>
  isAdding?: boolean
  lockReason?: string
}

function normalizeHostname(rawHostname: string, wildcard: boolean) {
  const lower = rawHostname.trim().toLowerCase()
  return wildcard && !lower.startsWith("*.") ? `*.${lower}` : lower
}

function validateHostname(
  hostname: string,
  tlsMode: TlsModeInput,
  t: (key: string) => string
): string | null {
  if (hostname.length > 253) return t("domains.tooLong")
  if (hostname.startsWith("*.")) {
    if (tlsMode === "http01") {
      return t("domains.wildcardRequiresDns")
    }
    return WILDCARD_HOSTNAME_REGEX.test(hostname)
      ? null
      : t("domains.invalidWildcard")
  }
  return HOSTNAME_REGEX.test(hostname) ? null : t("domains.invalidHostname")
}

export function AddDomainDialog({
  onAdd,
  isAdding,
  lockReason,
}: AddDomainDialogProps): React.JSX.Element {
  const { t } = useTranslation(["apps", "common"])
  const [open, setOpen] = React.useState(false)
  const [hostname, setHostname] = React.useState("")
  const [tlsMode, setTlsMode] = React.useState<TlsModeInput>("auto")
  const [wildcard, setWildcard] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const bareHostname = hostname.trim().replace(/^\*\./, "")
  const isWildcard = wildcard || hostname.trim().startsWith("*.")

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    const normalized = normalizeHostname(hostname, wildcard)
    const validationError = validateHostname(normalized, tlsMode, t)
    if (validationError) {
      setError(validationError)
      return
    }
    setError(null)
    const saved = await onAdd({
      hostname: normalized,
      tls_mode: tlsMode,
      dns01_provider: tlsMode === "dns01" ? "cloudflare" : undefined,
      wildcard: normalized.startsWith("*."),
    }).then(
      () => true,
      () => false
    )
    if (!saved) return
    setOpen(false)
    setHostname("")
    setTlsMode("auto")
    setWildcard(false)
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button size="sm" disabled={Boolean(lockReason)}>
          {t("domains.addDomain")}
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t("domains.addCustom")}</DialogTitle>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="hostname">{t("domains.hostname")}</Label>
            <Input
              id="hostname"
              placeholder={t("domains.placeholder")}
              value={hostname}
              onChange={(e) => {
                setHostname(e.target.value)
                setError(null)
              }}
            />
          </div>

          <label className="flex items-center gap-2 text-sm">
            <Checkbox
              checked={isWildcard}
              disabled={tlsMode === "http01"}
              onCheckedChange={(checked) => {
                setWildcard(checked === true)
                if (checked !== true) setHostname(bareHostname)
                setError(null)
              }}
            />
            {t("domains.wildcardCert", {
              hostname: bareHostname || t("domains.exampleCom"),
            })}
          </label>

          <details className="group rounded-lg border border-border">
            <summary className="flex cursor-pointer list-none items-center justify-between gap-2 rounded-lg px-3 py-2 text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring">
              {t("domains.advancedOptions")}
              <RiArrowDownSLine
                className="size-4 text-muted-foreground transition-transform group-open:rotate-180"
                aria-hidden="true"
              />
            </summary>
            <div className="px-3 pt-1 pb-3">
              <CertificateValidationField
                value={tlsMode}
                wildcard={isWildcard}
                onChange={(mode) => {
                  setTlsMode(mode)
                  setError(null)
                }}
              />
            </div>
          </details>

          {error && (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          )}

          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setOpen(false)}
            >
              {t("common:cancel")}
            </Button>
            <Button
              type="submit"
              size="sm"
              loading={isAdding}
              disabled={!hostname.trim()}
            >
              {isAdding ? t("domains.adding") : t("domains.addDomain")}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  )
}
