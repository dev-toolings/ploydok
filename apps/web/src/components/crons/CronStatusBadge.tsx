// SPDX-License-Identifier: AGPL-3.0-only
import { useTranslation } from "react-i18next"
import { RiLoader4Line } from "@remixicon/react"
import type * as React from "react"
import type { CronStatus } from "../../lib/scheduled-jobs"

const NEUTRAL = "bg-muted text-muted-foreground"
const SUCCESS =
  "bg-pos-100 dark:bg-[#192e03]/60 text-pos-700 dark:text-[#9ae600]"
const FAILURE =
  "bg-neg-100 dark:bg-[#4d0218]/60 text-neg-700 dark:text-[#ff637e]"

const STATUS_CLASS: Record<CronStatus, string> = {
  healthy: SUCCESS,
  succeeded: SUCCESS,
  failed: FAILURE,
  timeout: FAILURE,
  missed: "bg-warn-100 dark:bg-[#432004]/60 text-warn-700 dark:text-[#fdc700]",
  running:
    "bg-brand-100 dark:bg-[#162456]/60 text-brand-700 dark:text-[#51a2ff]",
  paused: NEUTRAL,
  pending: NEUTRAL,
}

export function CronStatusBadge({
  status,
}: {
  status: CronStatus
}): React.JSX.Element {
  const { t } = useTranslation("crons")
  return (
    <span
      className={`inline-flex w-fit items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap ${STATUS_CLASS[status]}`}
    >
      {status === "running" ? (
        <RiLoader4Line className="size-3 animate-spin" aria-hidden="true" />
      ) : null}
      {t(`status.${status}`)}
    </span>
  )
}
