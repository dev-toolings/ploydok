// SPDX-License-Identifier: AGPL-3.0-only
import { useTranslation } from "react-i18next"
import { Badge } from "@workspace/ui/components/badge"
import type * as React from "react"
import type { DeliveryDecision } from "../../lib/webhooks"

const POSITIVE =
  "bg-pos-100 text-pos-700 dark:bg-[#192e03]/60 dark:text-[#9ae600]"
const WARNING =
  "bg-warn-100 text-warn-700 dark:bg-[#432004]/60 dark:text-[#fdc700]"
const INFO =
  "bg-brand-100 text-brand-700 dark:bg-[#162456]/60 dark:text-[#51a2ff]"
const NEGATIVE =
  "bg-neg-100 text-neg-700 dark:bg-[#4d0218]/60 dark:text-[#ff637e]"

// Every other decision is a skip: neutral, with its own label.
const TONES: Partial<Record<DeliveryDecision, string>> = {
  enqueued: POSITIVE,
  coalesced: WARNING,
  retried: INFO,
  invalid_signature: NEGATIVE,
  error: NEGATIVE,
}

export function DecisionBadge({
  decision,
  reason,
}: {
  decision: DeliveryDecision
  reason?: string | null
}): React.JSX.Element {
  const { t } = useTranslation("workspace")
  const label = t(`deliveries.decisions.${decision}`)
  return (
    <Badge
      variant="secondary"
      title={reason ?? label}
      className={TONES[decision]}
    >
      {label}
    </Badge>
  )
}
