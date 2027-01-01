// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import {
  RiDownload2Line,
  RiFileCodeLine,
  RiFileExcel2Line,
} from "@remixicon/react"
import { Button } from "@workspace/ui/components/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@workspace/ui/components/dropdown-menu"
import { toast } from "sonner"
import { useTranslation } from "react-i18next"
import { ApiError } from "../../lib/api"
import { exportAuditLog } from "../../lib/audit"
import type { AuditFilterParams } from "../../lib/audit"

interface AuditExportMenuProps {
  orgId: string | undefined
  filters: AuditFilterParams
  disabled?: boolean
  onExportComplete: () => void
}

export function AuditExportMenu({
  orgId,
  filters,
  disabled = false,
  onExportComplete,
}: AuditExportMenuProps): React.JSX.Element {
  const { t } = useTranslation("workspace")
  const [exporting, setExporting] = React.useState(false)

  const handleExport = React.useCallback(
    async (format: "csv" | "json") => {
      if (!orgId || exporting) return
      setExporting(true)
      try {
        const result = await exportAuditLog(orgId, filters, format)
        if (result.truncated) {
          toast.warning(
            t("audit.export.truncatedToast", {
              format: format.toUpperCase(),
              cap: result.rowCap,
            })
          )
        } else {
          toast.success(
            t("audit.export.successToast", { format: format.toUpperCase() })
          )
        }
        onExportComplete()
      } catch (err) {
        if (err instanceof ApiError && err.status === 403) {
          toast.error(t("audit.ownerOnly"))
        } else {
          toast.error(t("audit.export.failedToast"))
        }
      } finally {
        setExporting(false)
      }
    },
    [exporting, filters, onExportComplete, orgId, t]
  )

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="outline"
          size="sm"
          loading={exporting}
          disabled={disabled || !orgId}
        >
          <RiDownload2Line className="size-4" />
          {t("audit.export.button")}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-72">
        <DropdownMenuLabel className="space-y-1 py-2 font-normal">
          <p className="text-xs font-semibold text-foreground">
            {t("audit.export.menuTitle")}
          </p>
          <p className="text-xs leading-relaxed text-muted-foreground">
            {t("audit.export.menuHint")}
          </p>
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          disabled={exporting}
          onSelect={() => void handleExport("csv")}
        >
          <RiFileExcel2Line className="size-4" />
          <span>{t("audit.export.csv")}</span>
        </DropdownMenuItem>
        <DropdownMenuItem
          disabled={exporting}
          onSelect={() => void handleExport("json")}
        >
          <RiFileCodeLine className="size-4" />
          <span>{t("audit.export.json")}</span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
