// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { useTranslation } from "react-i18next"
import { DataTable } from "@workspace/ui/components/data-table"
import { Badge } from "@workspace/ui/components/badge"
import { Segmented } from "../dashboard/WorkspaceInsights"
import type { ColumnDef } from "@workspace/ui/components/data-table"
import type { PlatformStack, StackComponent } from "../../lib/advisories"

type Filter = "attention" | "all"

const PAGE_SIZE = 20

/** Known advisories first, then pending updates; the API order otherwise. */
function rank(item: StackComponent): number {
  if (item.advisories) return 0
  return item.updateAvailable ? 1 : 2
}

export function PlatformStackTable({
  stack,
  refreshing,
}: {
  stack: PlatformStack | null
  refreshing: boolean
}): React.JSX.Element {
  const { t, i18n } = useTranslation("monitoring")
  const [filter, setFilter] = React.useState<Filter>("all")
  const components = stack?.components
  // Stable between renders: new rows send the table back to its first page.
  const rows = React.useMemo(
    () =>
      (components ?? [])
        .filter((item) => filter === "all" || rank(item) < 2)
        .sort((a, b) => rank(a) - rank(b)),
    [components, filter]
  )

  if (!stack) {
    return (
      <p
        role="status"
        className="rounded-md border border-dashed border-panel-border bg-panel-inset px-4 py-16 text-center text-sm text-muted-foreground"
      >
        {t(refreshing ? "advisories.stack.scanning" : "advisories.stack.empty")}
      </p>
    )
  }

  const attention = stack.components.filter((item) => rank(item) < 2)
  const date = (value: string, time?: boolean) =>
    new Date(value).toLocaleString(i18n.resolvedLanguage, {
      dateStyle: "medium",
      ...(time ? { timeStyle: "short" } : { timeZone: "UTC" }),
    })

  const columns: Array<ColumnDef<StackComponent>> = [
    {
      id: "component",
      header: t("advisories.stack.component"),
      cell: ({ row: { original: item } }) => (
        <>
          <span className="break-words">{item.name}</span>
          <div className="text-xs font-normal text-muted-foreground">
            {t(`advisories.stack.kinds.${KIND_KEYS[item.ecosystem]}`)}
            {item.eol
              ? ` · ${t("advisories.stack.eol", { date: date(item.eol) })}`
              : null}
          </div>
        </>
      ),
    },
    {
      id: "current",
      header: t("advisories.stack.current"),
      cell: ({ row: { original: item } }) => (
        <span className="font-mono text-xs font-normal whitespace-nowrap">
          {item.current}
        </span>
      ),
    },
    {
      id: "latest",
      header: t("advisories.stack.latest"),
      cell: ({ row: { original: item } }) => (
        <span className="font-mono text-xs font-normal whitespace-nowrap">
          {item.latest ?? t("advisories.stack.unknown")}
        </span>
      ),
    },
    {
      id: "status",
      header: t("advisories.stack.status"),
      cell: ({ row: { original: item } }) => (
        <div className="flex flex-wrap gap-1.5">
          {item.advisories ? (
            <Badge className="bg-red-100 text-red-900">
              {t("advisories.stack.advisories", { count: item.advisories })}
            </Badge>
          ) : null}
          {item.updateAvailable ? (
            <Badge className="bg-yellow-100 text-yellow-900">
              {t("advisories.stack.update")}
            </Badge>
          ) : item.latest && /^\d/.test(item.current) ? (
            <Badge variant="secondary">{t("advisories.stack.upToDate")}</Badge>
          ) : null}
          {item.advisories === null ? (
            <span className="self-center text-xs font-normal text-muted-foreground">
              {t("advisories.stack.notCovered")}
            </span>
          ) : null}
        </div>
      ),
    },
  ]

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-3xl text-sm text-muted-foreground">
          {t("advisories.stack.hint", { date: date(stack.checkedAt, true) })}
        </p>
        <Segmented
          label={t("advisories.stack.filter")}
          value={filter}
          onChange={setFilter}
          options={[
            {
              value: "all",
              label: t("advisories.stack.all", {
                total: stack.components.length,
              }),
            },
            {
              value: "attention",
              label: t("advisories.stack.attention", {
                total: attention.length,
              }),
            },
          ]}
        />
      </div>
      {rows.length === 0 ? (
        <p
          role="status"
          className="rounded-md border border-dashed border-panel-border bg-panel-inset px-4 py-16 text-center text-sm text-muted-foreground"
        >
          {t("advisories.stack.upToDateAll")}
        </p>
      ) : (
        <DataTable
          columns={columns}
          rows={rows}
          pageSize={PAGE_SIZE}
          paginate={rows.length > PAGE_SIZE}
          paginationLabels={{
            previous: t("common:previous"),
            next: t("common:next"),
          }}
        />
      )}
    </div>
  )
}

const KIND_KEYS = {
  platform: "platform",
  engine: "engine",
  npm: "npm",
  "crates.io": "crates",
} as const
