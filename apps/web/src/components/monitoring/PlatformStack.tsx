// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { useTranslation } from "react-i18next"
import { TableFrame } from "@workspace/ui/components/table-frame"
import { Badge } from "@workspace/ui/components/badge"
import { Segmented } from "../dashboard/WorkspaceInsights"
import type { PlatformStack, StackComponent } from "../../lib/advisories"

type Filter = "attention" | "all"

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
  const rows = [...(filter === "all" ? stack.components : attention)].sort(
    (a, b) => rank(a) - rank(b)
  )
  const date = (value: string, time?: boolean) =>
    new Date(value).toLocaleString(i18n.resolvedLanguage, {
      dateStyle: "medium",
      ...(time ? { timeStyle: "short" } : { timeZone: "UTC" }),
    })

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
        <TableFrame>
          <table className="w-full text-left text-sm">
            <thead className="text-xs text-muted-foreground">
              <tr>
                <th className="px-3 py-2">{t("advisories.stack.component")}</th>
                <th className="px-3 py-2">{t("advisories.stack.current")}</th>
                <th className="px-3 py-2">{t("advisories.stack.latest")}</th>
                <th className="px-3 py-2">{t("advisories.stack.status")}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((item) => (
                <tr
                  key={`${item.ecosystem}:${item.name}@${item.current}`}
                  className="border-b border-border last:border-b-0"
                >
                  <td className="px-3 py-2.5">
                    <span className="font-medium break-words text-foreground">
                      {item.name}
                    </span>
                    <div className="text-xs text-muted-foreground">
                      {t(`advisories.stack.kinds.${KIND_KEYS[item.ecosystem]}`)}
                      {item.eol
                        ? ` · ${t("advisories.stack.eol", { date: date(item.eol) })}`
                        : null}
                    </div>
                  </td>
                  <td className="px-3 py-2.5 font-mono text-xs whitespace-nowrap">
                    {item.current}
                  </td>
                  <td className="px-3 py-2.5 font-mono text-xs whitespace-nowrap">
                    {item.latest ?? t("advisories.stack.unknown")}
                  </td>
                  <td className="px-3 py-2.5">
                    <div className="flex flex-wrap gap-1.5">
                      {item.advisories ? (
                        <Badge className="bg-red-100 text-red-900">
                          {t("advisories.stack.advisories", {
                            count: item.advisories,
                          })}
                        </Badge>
                      ) : null}
                      {item.updateAvailable ? (
                        <Badge className="bg-yellow-100 text-yellow-900">
                          {t("advisories.stack.update")}
                        </Badge>
                      ) : item.latest && /^\d/.test(item.current) ? (
                        <Badge variant="secondary">
                          {t("advisories.stack.upToDate")}
                        </Badge>
                      ) : null}
                      {item.advisories === null ? (
                        <span className="self-center text-xs text-muted-foreground">
                          {t("advisories.stack.notCovered")}
                        </span>
                      ) : null}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableFrame>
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
