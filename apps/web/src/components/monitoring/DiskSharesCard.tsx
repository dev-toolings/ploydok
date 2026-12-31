// SPDX-License-Identifier: AGPL-3.0-only
import { useTranslation } from "react-i18next"
import { diskShares } from "@ploydok/shared"
import { cn } from "@workspace/ui/lib/utils"
import { formatDiskBytes } from "./DiskInsightsPanel"
import { CARD, TILE } from "./surface"
import type { DiskShare, DiskUsageResponse } from "@ploydok/shared"
import type * as React from "react"

const SHARE_COLORS: Record<DiskShare["owner"], string> = {
  apps: "bg-viz-400",
  platform: "bg-chart-1",
  build_cache: "bg-chart-2",
  shared: "bg-chart-3",
  system: "bg-chart-4",
}

const DETAIL_COUNT = 3

/** Splits the used disk of the whole server by owner. The shares add up. */
export function DiskSharesCard({
  usage,
  loading,
}: {
  usage: DiskUsageResponse | undefined
  loading: boolean
}): React.JSX.Element {
  const { t } = useTranslation("monitoring")
  const shares = diskShares(usage?.storage ?? null)
  const total = shares?.reduce((sum, share) => sum + share.bytes, 0) ?? 0
  const oldImages = usage?.registryReclaimableBytes ?? 0

  return (
    <section
      aria-labelledby="disk-shares-heading"
      className={cn(CARD, "gap-3")}
    >
      <div>
        <h2
          id="disk-shares-heading"
          className="text-base font-medium text-foreground"
        >
          {t("adminDisk.shares.title")}
        </h2>
        <p className="mt-0.5 text-[13px] leading-[18px] text-muted-foreground">
          {t("adminDisk.shares.hint")}
        </p>
      </div>

      {shares && total > 0 ? (
        <>
          <div
            aria-hidden="true"
            className="flex h-2 w-full gap-0.5 overflow-hidden rounded-full"
          >
            {shares.map((share) => (
              <div
                key={share.owner}
                className={cn("min-w-1", SHARE_COLORS[share.owner])}
                style={{ flexGrow: share.bytes / total, flexBasis: 0 }}
              />
            ))}
          </div>
          <dl className="grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-[repeat(auto-fit,minmax(200px,1fr))]">
            {shares.map((share) => (
              <div key={share.owner} className={cn(TILE, "gap-0.5")}>
                <dt className="flex items-center gap-1.5 text-[13px] leading-[18px] font-medium text-muted-foreground">
                  <span
                    aria-hidden="true"
                    className={cn(
                      "size-2 shrink-0 rounded-full",
                      SHARE_COLORS[share.owner]
                    )}
                  />
                  {t(`adminDisk.shares.owners.${share.owner}`)}
                </dt>
                <dd className="flex items-baseline gap-2">
                  <span className="text-2xl leading-[34px] font-medium text-foreground tabular-nums">
                    {formatDiskBytes(share.bytes)}
                  </span>
                  <span className="text-[13px] text-muted-foreground tabular-nums">
                    {Math.round((share.bytes / total) * 100)}%
                  </span>
                </dd>
                <dd>
                  <ShareDetails share={share} />
                  {share.owner === "platform" && oldImages > 0 ? (
                    <p className="mt-1 text-xs text-muted-foreground">
                      {t("adminDisk.shares.oldImages", {
                        bytes: formatDiskBytes(oldImages),
                      })}
                    </p>
                  ) : null}
                </dd>
              </div>
            ))}
          </dl>
        </>
      ) : loading || usage?.stale ? (
        <div
          aria-busy="true"
          className="grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-4"
        >
          {[0, 1, 2, 3].map((tile) => (
            <div key={tile} className="h-28 skeleton-surface rounded-[10px]" />
          ))}
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">
          {t("adminDisk.shares.unavailable")}
        </p>
      )}
    </section>
  )
}

function ShareDetails({ share }: { share: DiskShare }): React.JSX.Element {
  const { t } = useTranslation("monitoring")
  if (share.owner === "system" || share.owner === "shared") {
    return (
      <p className="text-xs text-muted-foreground">
        {t(`adminDisk.shares.${share.owner}Hint`)}
      </p>
    )
  }
  const rest = share.items.slice(DETAIL_COUNT)
  return (
    <ul className="space-y-0.5 text-xs text-muted-foreground">
      {share.items.slice(0, DETAIL_COUNT).map((item) => {
        // Volume names are technical: their kind says more here.
        const label = t(`adminDisk.shares.kinds.${item.kind}`)
        const name =
          item.kind === "volume" || !item.name
            ? label
            : item.kind === "data"
              ? item.name
              : `${item.name} · ${label}`
        return (
          <li
            key={`${item.kind}:${item.name}`}
            className="flex justify-between gap-2"
          >
            <span className="min-w-0 truncate" title={item.name || label}>
              {name}
            </span>
            <span className="shrink-0 tabular-nums">
              {formatDiskBytes(item.bytes)}
            </span>
          </li>
        )
      })}
      {rest.length > 0 ? (
        <li className="flex justify-between gap-2">
          <span>{t("adminDisk.shares.others", { count: rest.length })}</span>
          <span className="shrink-0 tabular-nums">
            {formatDiskBytes(rest.reduce((sum, item) => sum + item.bytes, 0))}
          </span>
        </li>
      ) : null}
    </ul>
  )
}
