// SPDX-License-Identifier: AGPL-3.0-only
import { useTranslation } from "react-i18next"
import { RiAlertLine } from "@remixicon/react"
import { Alert, AlertDescription } from "@workspace/ui/components/alert"
import type * as React from "react"

/** Shown before a hostname is removed while the CDN of its app uses it. */
export function CdnRemovalAlert({
  hostname,
}: {
  hostname: string
}): React.JSX.Element {
  const { t } = useTranslation("apps")
  return (
    <Alert className="border-amber-500/40 bg-amber-500/10">
      <RiAlertLine
        className="text-amber-600 dark:text-amber-400"
        aria-hidden="true"
      />
      <AlertDescription className="break-words text-foreground">
        {t("domains.cdnWarning", { hostname })}
      </AlertDescription>
    </Alert>
  )
}
