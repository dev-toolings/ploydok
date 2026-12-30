// SPDX-License-Identifier: AGPL-3.0-only
import { useTranslation } from "react-i18next"
import { Button } from "@workspace/ui/components/button"
import type * as React from "react"
import type { ApiError } from "../../lib/api"

export function CronLoadError({
  error,
  retrying,
  onRetry,
}: {
  error: ApiError
  retrying: boolean
  onRetry: () => void
}): React.JSX.Element {
  const { t } = useTranslation("crons")
  // The API reserves crons to owners: retrying cannot help.
  const forbidden = error.status === 403
  return (
    <div
      role="alert"
      className="rounded-xl border border-destructive/25 bg-destructive/5 px-4 py-5"
    >
      <p className="text-sm font-medium text-destructive">
        {forbidden ? t("errors.ownerOnly") : t("errors.load")}
      </p>
      {forbidden ? null : (
        <>
          <p className="mt-1 text-sm text-muted-foreground">{error.message}</p>
          <Button
            variant="outline"
            size="sm"
            className="mt-3"
            onClick={onRetry}
            loading={retrying}
          >
            {t("common:retry")}
          </Button>
        </>
      )}
    </div>
  )
}
