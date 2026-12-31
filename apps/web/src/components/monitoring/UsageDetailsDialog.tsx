// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { RiArrowRightSLine } from "@remixicon/react"
import { useQuery } from "@tanstack/react-query"
import { useTranslation } from "react-i18next"
import { diskShares } from "@ploydok/shared"
import { Button } from "@workspace/ui/components/button"
import { Skeleton } from "@workspace/ui/components/skeleton"
import { getDiskUsage } from "../../lib/disk"
import { getMemoryDetail } from "../../lib/host-stats"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "../i18n/dialog"
import type { MemoryDetail } from "@ploydok/shared"

interface Row {
  key: string
  name: string
  /** What the name refers to, when the name does not say it. */
  detail?: string
  bytes: number
}

interface Group {
  key: string
  label: string
  bytes: number
  rows: Array<Row>
}

type Translate = ReturnType<typeof useTranslation<"monitoring">>["t"]

/** Everything that uses the memory of the server, by owner. */
export function MemoryDetailsDialog(): React.JSX.Element {
  const { t } = useTranslation("monitoring")
  const [open, setOpen] = React.useState(false)
  const { data, error } = useQuery({
    queryKey: ["host-stats", "memory"],
    queryFn: getMemoryDetail,
    enabled: open,
    // The first answer only starts the measurement.
    refetchInterval: (query) => (query.state.data?.items ? 10_000 : 1_000),
  })
  return (
    <UsageDetailsDialog
      open={open}
      onOpenChange={setOpen}
      title={t("usageDetails.memoryTitle")}
      description={t("usageDetails.memoryHint")}
      trigger={t("usageDetails.memoryTrigger")}
      groups={data?.items ? memoryGroups(data.items, t) : null}
      failed={error !== null}
    />
  )
}

/** Everything that uses the disk of the server, by owner. */
export function DiskDetailsDialog({
  footer,
}: {
  footer?: React.ReactNode
}): React.JSX.Element {
  const { t } = useTranslation("monitoring")
  const [open, setOpen] = React.useState(false)
  const { data, error } = useQuery({
    queryKey: ["admin", "disk", "usage"],
    queryFn: () => getDiskUsage(),
    enabled: open,
    staleTime: 60_000,
    refetchInterval: (query) => (query.state.data?.stale ? 1_000 : false),
  })
  const groups = data ? diskGroups(data.storage, t) : null
  return (
    <UsageDetailsDialog
      open={open}
      onOpenChange={setOpen}
      title={t("usageDetails.diskTitle")}
      description={t("usageDetails.diskHint")}
      trigger={t("usageDetails.diskTrigger")}
      groups={groups}
      failed={error !== null || (data !== undefined && !data.stale && !groups)}
      footer={footer}
    />
  )
}

/** Same units as the tiles the dialogs open from. */
function useByteFormat(): (bytes: number) => string {
  const { t, i18n } = useTranslation("monitoring")
  const format = new Intl.NumberFormat(i18n.language, {
    maximumFractionDigits: 1,
  })
  return (bytes) => {
    if (bytes >= 1024 ** 3)
      return `${format.format(bytes / 1024 ** 3)} ${t("host.gib")}`
    if (bytes < 1024 ** 2) return `< 1 ${t("host.mib")}`
    return `${Math.round(bytes / 1024 ** 2)} ${t("host.mib")}`
  }
}

function UsageDetailsDialog({
  open,
  onOpenChange,
  title,
  description,
  trigger,
  groups,
  failed,
  footer,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  description: string
  /** Accessible name: the visible label is the same in both tiles. */
  trigger: string
  /** Null until the first measurement. */
  groups: Array<Group> | null
  failed: boolean
  footer?: React.ReactNode
}): React.JSX.Element {
  const { t } = useTranslation("monitoring")
  const formatBytes = useByteFormat()
  const total = groups?.reduce((sum, group) => sum + group.bytes, 0) ?? 0
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="xs"
          aria-label={trigger}
          className="ml-auto"
        >
          {t("usageDetails.trigger")}
        </Button>
      </DialogTrigger>
      <DialogContent className="flex max-h-[calc(100dvh-2rem)] flex-col sm:max-w-2xl">
        <DialogHeader className="pr-8">
          <DialogTitle>
            {title}
            {groups ? (
              <span className="ml-2 font-normal text-muted-foreground tabular-nums">
                {formatBytes(total)}
              </span>
            ) : null}
          </DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <div className="-mx-4 min-h-0 flex-1 scrollbar-thin space-y-2 overflow-y-auto overscroll-contain border-t px-4 pt-4">
          {groups ? (
            groups.map((group) => (
              <GroupSection key={group.key} group={group} total={total} />
            ))
          ) : failed ? (
            <p role="alert" className="py-8 text-center text-sm">
              {t("usageDetails.unavailable")}
            </p>
          ) : (
            <div aria-busy="true" className="space-y-3 pb-4">
              {[0, 1, 2, 3, 4, 5].map((row) => (
                <Skeleton key={row} className="h-8 w-full" />
              ))}
            </div>
          )}
        </div>
        {footer ? <div className="flex justify-end">{footer}</div> : null}
      </DialogContent>
    </Dialog>
  )
}

function GroupSection({
  group,
  total,
}: {
  group: Group
  total: number
}): React.JSX.Element {
  const formatBytes = useByteFormat()
  const share = (bytes: number) => {
    const pct = total > 0 ? (bytes / total) * 100 : 0
    return pct > 0 && pct < 1 ? "<1%" : `${Math.round(pct)}%`
  }
  return (
    // Native disclosure: keyboard and screen readers work without any code.
    <details className="group/usage">
      <summary className="flex cursor-pointer list-none items-center gap-3 rounded-lg bg-muted px-3 py-2 text-[13px] font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
        <RiArrowRightSLine
          aria-hidden="true"
          className="size-4 shrink-0 text-muted-foreground transition-transform group-open/usage:rotate-90 motion-reduce:transition-none"
        />
        <span className="min-w-0 flex-1 truncate">
          {group.label}
          <span className="ml-2 font-normal text-muted-foreground tabular-nums">
            {group.rows.length}
          </span>
        </span>
        <span className="tabular-nums">{formatBytes(group.bytes)}</span>
        <span className="w-9 text-right text-muted-foreground tabular-nums">
          {share(group.bytes)}
        </span>
      </summary>
      <ul className="divide-y divide-border/60">
        {group.rows.map((row) => (
          <li
            key={row.key}
            className="flex items-baseline gap-3 py-2 pr-3 pl-10 text-[13px]"
          >
            <span className="min-w-0 flex-1">
              <span className="block break-words">{row.name}</span>
              {row.detail ? (
                <span className="block text-xs text-muted-foreground">
                  {row.detail}
                </span>
              ) : null}
            </span>
            <span className="shrink-0 font-medium tabular-nums">
              {formatBytes(row.bytes)}
            </span>
            <span className="w-9 shrink-0 text-right text-muted-foreground tabular-nums">
              {share(row.bytes)}
            </span>
          </li>
        ))}
      </ul>
    </details>
  )
}

/** `ploydok_api` and `ploydok-api` are listed under Ploydok already. */
const withoutPrefix = (name: string) => name.replace(/^ploydok[_-]/, "")

const MEMORY_OWNERS = ["apps", "platform", "system"] as const
const HOST_UNITS = {
  "docker.service": "docker",
  "containerd.service": "containerd",
  "user.slice": "sessions",
  "init.scope": "systemd",
} as const
const APP_KINDS = ["app", "database", "service", "preview"] as const

function memoryGroups(
  items: NonNullable<MemoryDetail["items"]>,
  t: Translate
): Array<Group> {
  const describe = (item: (typeof items)[number]) => {
    if (item.kind === "rest") return { name: t("usageDetails.units.kernel") }
    if (item.kind === "reserve")
      return { name: t("usageDetails.units.reserve") }
    if (item.owner === "system") {
      const known = item.name in HOST_UNITS
      return known
        ? {
            name: t(
              `usageDetails.units.${HOST_UNITS[item.name as keyof typeof HOST_UNITS]}`
            ),
          }
        : { name: item.name.replace(/\.service$/, "") }
    }
    const kind = APP_KINDS.find((known) => known === item.kind)
    return {
      name: item.owner === "platform" ? withoutPrefix(item.name) : item.name,
      detail: [
        kind ? t(`usageDetails.kinds.${kind}`) : null,
        item.count > 1
          ? t("usageDetails.replicas", { count: item.count })
          : null,
      ]
        .filter(Boolean)
        .join(" · "),
    }
  }
  return MEMORY_OWNERS.map((owner) => {
    const owned = items.filter((item) => item.owner === owner)
    return {
      key: owner,
      label: t(`usageDetails.owners.${owner}`),
      bytes: owned.reduce((sum, item) => sum + item.bytes, 0),
      rows: owned.map((item, index) => ({
        key: `${item.kind}:${item.name}:${index}`,
        bytes: item.bytes,
        ...describe(item),
      })),
    }
  }).filter((group) => group.bytes > 0)
}

function diskGroups(
  storage: Parameters<typeof diskShares>[0],
  t: Translate
): Array<Group> | null {
  const shares = diskShares(storage)
  if (!shares) return null
  return shares.map((share) => {
    const label = t(`adminDisk.shares.owners.${share.owner}`)
    if (share.owner === "system" || share.owner === "shared") {
      return {
        key: share.owner,
        label,
        bytes: share.bytes,
        rows: [
          {
            key: share.owner,
            name: t(`adminDisk.shares.${share.owner}Hint`),
            bytes: share.bytes,
          },
        ],
      }
    }
    return {
      key: share.owner,
      label,
      bytes: share.bytes,
      rows: share.items.map((item, index) => {
        const kind = t(`adminDisk.shares.kinds.${item.kind}`)
        const name =
          share.owner === "platform" ? withoutPrefix(item.name) : item.name
        return {
          key: `${item.kind}:${item.name}:${index}`,
          name: name || kind,
          ...(name ? { detail: kind } : {}),
          bytes: item.bytes,
        }
      }),
    }
  })
}
