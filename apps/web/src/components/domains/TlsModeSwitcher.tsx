// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { useTranslation } from "react-i18next"
import { Button } from "@workspace/ui/components/button"
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "../i18n/dialog"
import { CertificateValidationField } from "./CertificateValidationField"
import type { TlsMode, TlsModeInput } from "../../lib/domains"

export interface TlsModeSwitcherProps {
  domainId: string
  wildcard: boolean
  currentMode: TlsMode
  open: boolean
  onOpenChange: (open: boolean) => void
  onSwitch: (params: {
    domainId: string
    tls_mode: TlsModeInput
    dns01_provider?: "cloudflare"
  }) => Promise<unknown>
  isSwitching?: boolean
}

export function TlsModeSwitcher({
  domainId,
  wildcard,
  currentMode,
  open,
  onOpenChange,
  onSwitch,
  isSwitching,
}: TlsModeSwitcherProps): React.JSX.Element {
  const { t } = useTranslation(["apps", "common"])
  const [tlsMode, setTlsMode] = React.useState<TlsModeInput>(currentMode)

  React.useEffect(() => {
    if (!open) return
    setTlsMode(currentMode)
  }, [currentMode, open])

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    const saved = await onSwitch({
      domainId,
      tls_mode: tlsMode,
      dns01_provider: tlsMode === "dns01" ? "cloudflare" : undefined,
    }).then(
      () => true,
      () => false
    )
    if (saved) onOpenChange(false)
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>{t("domains.switchTitle")}</DialogTitle>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          <CertificateValidationField
            value={tlsMode}
            wildcard={wildcard}
            onChange={setTlsMode}
          />

          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
              {t("common:cancel")}
            </Button>
            <Button type="submit" size="sm" loading={isSwitching}>
              {isSwitching ? t("domains.switching") : t("domains.apply")}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  )
}
