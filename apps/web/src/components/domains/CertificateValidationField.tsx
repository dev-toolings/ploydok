// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { useTranslation } from "react-i18next"
import { Label } from "@workspace/ui/components/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@workspace/ui/components/select"
import type { TlsModeInput } from "../../lib/domains"

/** How Let's Encrypt checks the domain. Unrelated to HTTP/2 or HTTP/3. */
export function CertificateValidationField({
  value,
  onChange,
  wildcard,
}: {
  value: TlsModeInput
  onChange: (value: TlsModeInput) => void
  wildcard: boolean
}): React.JSX.Element {
  const { t } = useTranslation("apps")
  const id = React.useId()
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{t("domains.validation")}</Label>
      <Select
        value={value}
        onValueChange={(next) => onChange(next as TlsModeInput)}
      >
        <SelectTrigger
          id={id}
          className="w-full"
          aria-describedby={`${id}-hint`}
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="auto">{t("domains.validationAuto")}</SelectItem>
          <SelectItem value="http01" disabled={wildcard}>
            {t("domains.http01Short")}
          </SelectItem>
          <SelectItem value="dns01">{t("domains.validationDns01")}</SelectItem>
        </SelectContent>
      </Select>
      <p id={`${id}-hint`} className="text-xs leading-5 text-muted-foreground">
        {t(`domains.validationHint.${value}`)}
      </p>
    </div>
  )
}
