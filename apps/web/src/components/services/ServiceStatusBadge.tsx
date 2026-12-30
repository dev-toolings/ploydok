// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { Badge } from "@workspace/ui/components/badge"
import { useTranslation } from "react-i18next"
import type { ServiceStatus } from "../../lib/services"

const STATUS_VARIANTS: Record<
  string,
  "success" | "secondary" | "destructive" | "outline"
> = {
  running: "success",
  pending: "secondary",
  created: "secondary",
  stopped: "outline",
  failed: "destructive",
  deleting: "secondary",
}

interface ServiceStatusBadgeProps {
  status: ServiceStatus | null | undefined
}

export function ServiceStatusBadge({
  status,
}: ServiceStatusBadgeProps): React.JSX.Element {
  const { t } = useTranslation("services")
  const key = status ?? "unknown"
  const label = t(`statuses.${key}`, { defaultValue: key })
  const settling = key === "pending" || key === "created" || key === "deleting"
  return (
    <Badge variant={STATUS_VARIANTS[key] ?? "outline"} role="status">
      <span
        aria-hidden="true"
        className={`size-1.5 rounded-full bg-current ${settling ? "motion-safe:animate-pulse" : ""}`}
      />
      {label}
    </Badge>
  )
}
