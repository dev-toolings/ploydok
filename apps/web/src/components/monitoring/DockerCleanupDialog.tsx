// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { RiEraserLine } from "@remixicon/react"
import { useTranslation } from "react-i18next"
import { Button } from "@workspace/ui/components/button"
import { Input } from "@workspace/ui/components/input"
import { cn } from "@workspace/ui/lib/utils"
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "../i18n/dialog"
import { formatDiskBytes } from "./DiskInsightsPanel"
import type {
  CleanupCandidate,
  DiskUsageResponse,
  DockerCleanupSelection,
} from "@ploydok/shared"

const GROUPS = ["containers", "images", "networks", "caches"] as const
type Group = (typeof GROUPS)[number]

interface CleanupItem {
  key: string
  group: Group
  id: string
  name: string
  /** null when the size is not measured. */
  sizeBytes: number | null
  detail: string
  /** Keys of the containers to remove before this image. */
  blockedBy: Array<string>
}

const containerKey = (id: string) => `containers:${id}`

export function DockerCleanupDialog({
  usage,
  pending,
  disabled,
  onClean,
}: {
  usage: DiskUsageResponse | undefined
  pending: boolean
  disabled: boolean
  onClean: (selection: DockerCleanupSelection) => Promise<unknown>
}): React.JSX.Element {
  const { t } = useTranslation("monitoring")
  const [open, setOpen] = React.useState(false)
  const [search, setSearch] = React.useState("")
  const [picked, setPicked] = React.useState<ReadonlySet<string>>(new Set())

  const candidates = usage?.cleanupCandidates ?? null
  const registryBytes = usage?.registryReclaimableBytes ?? null
  const items = React.useMemo(
    () => (candidates ? toItems(candidates, registryBytes, t) : []),
    [candidates, registryBytes, t]
  )
  const names = new Map(items.map((item) => [item.key, item.name]))
  const isBlocked = (item: CleanupItem, keys: ReadonlySet<string>) =>
    item.blockedBy.some((key) => !keys.has(key))
  // Derived, so an entry that left the inventory or lost its container
  // selection is never sent.
  const selected = items.filter(
    (item) => picked.has(item.key) && !isBlocked(item, picked)
  )
  const selectedKeys = new Set(selected.map((item) => item.key))

  const query = search.trim().toLowerCase()
  const visible = query
    ? items.filter((item) =>
        `${item.name} ${item.detail} ${item.id}`.toLowerCase().includes(query)
      )
    : items

  const toggle = (targets: Array<CleanupItem>, checked: boolean) => {
    const next = new Set(picked)
    for (const { key } of targets) {
      if (checked) next.add(key)
      else next.delete(key)
    }
    setPicked(next)
  }

  /** A group box covers what can be picked now, given its own containers. */
  const groupBox = (targets: Array<CleanupItem>) => {
    const after = new Set([...picked, ...targets.map((item) => item.key)])
    const reachable = targets.filter((item) => !isBlocked(item, after))
    const count = reachable.filter((item) => selectedKeys.has(item.key)).length
    return {
      checked: reachable.length > 0 && count === reachable.length,
      indeterminate: count > 0 && count < reachable.length,
      disabled: pending || reachable.length === 0,
      onChange: (checked: boolean) =>
        toggle(checked ? reachable : targets, checked),
    }
  }

  const changeOpen = (next: boolean) => {
    if (pending) return
    if (next) {
      setSearch("")
      setPicked(new Set())
    }
    setOpen(next)
  }

  const submit = async () => {
    const ids = (group: Group) =>
      selected.filter((item) => item.group === group).map((item) => item.id)
    try {
      await onClean({
        containers: ids("containers"),
        images: ids("images"),
        networks: ids("networks"),
        caches: ids("caches") as DockerCleanupSelection["caches"],
      })
      setOpen(false)
    } catch {
      // The mutation already reported it; the selection stays for a retry.
    }
  }

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogTrigger asChild>
        <Button
          type="button"
          variant="destructive"
          className="shrink-0"
          disabled={disabled}
        >
          <RiEraserLine />
          {t("adminDisk.cleanupDocker")}
        </Button>
      </DialogTrigger>
      <DialogContent className="flex max-h-[85dvh] flex-col sm:max-w-2xl">
        <DialogHeader className="pr-8">
          <DialogTitle className="leading-snug">
            {t("adminDisk.cleanupDialog.title")}
          </DialogTitle>
          <DialogDescription>
            {t("adminDisk.cleanupDialog.description")}
          </DialogDescription>
        </DialogHeader>

        {candidates === null ? (
          <p
            role="status"
            className="py-10 text-center text-sm text-muted-foreground"
          >
            {t(
              !usage || usage.stale
                ? "adminDisk.cleanupDialog.measuring"
                : "adminDisk.cleanupDialog.unavailable"
            )}
          </p>
        ) : (
          <>
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
              <Input
                type="search"
                name="cleanup-search"
                autoComplete="off"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder={t("adminDisk.cleanupDialog.search")}
                aria-label={t("adminDisk.cleanupDialog.search")}
                className="sm:flex-1"
              />
              <label className="flex shrink-0 cursor-pointer items-center gap-2 px-3 text-sm font-medium sm:px-0">
                <Checkbox {...groupBox(visible)} />
                {t("adminDisk.cleanupDialog.selectAll")}
              </label>
            </div>

            <div className="-mx-4 min-h-0 flex-1 overflow-y-auto overscroll-contain border-t px-4">
              {visible.length === 0 ? (
                <p
                  role="status"
                  className="py-10 text-center text-sm text-muted-foreground"
                >
                  {t("adminDisk.cleanupDialog.noMatch")}
                </p>
              ) : null}
              {GROUPS.map((group) => {
                const rows = visible.filter((item) => item.group === group)
                if (rows.length === 0) return null
                return (
                  <fieldset key={group} className="min-w-0 pt-3">
                    <legend className="sr-only">
                      {t(`adminDisk.cleanupDialog.kinds.${group}`)}
                    </legend>
                    <label className="flex cursor-pointer items-center gap-3 rounded-lg bg-muted px-3 py-2 text-[13px] font-medium">
                      <Checkbox {...groupBox(rows)} />
                      <span className="flex-1">
                        {t(`adminDisk.cleanupDialog.kinds.${group}`)}
                      </span>
                      <span className="text-muted-foreground tabular-nums">
                        {rows.length}
                      </span>
                    </label>
                    <ul className="divide-y divide-border/60">
                      {rows.map((item) => {
                        const blocked = isBlocked(item, picked)
                        return (
                          <li key={item.key}>
                            <label
                              className={cn(
                                "flex items-start gap-3 px-3 py-2.5",
                                blocked
                                  ? "cursor-not-allowed"
                                  : "cursor-pointer"
                              )}
                            >
                              <Checkbox
                                className="mt-0.5"
                                checked={selectedKeys.has(item.key)}
                                disabled={pending || blocked}
                                onChange={(checked) => toggle([item], checked)}
                              />
                              <span className="min-w-0 flex-1">
                                <span
                                  className={cn(
                                    "block text-[13px] leading-5 break-all",
                                    group !== "caches" && "font-mono",
                                    blocked && "text-muted-foreground"
                                  )}
                                >
                                  {item.name}
                                </span>
                                {item.detail ? (
                                  <span className="block font-mono text-xs break-all text-muted-foreground">
                                    {item.detail}
                                  </span>
                                ) : null}
                                {blocked ? (
                                  <span className="block text-xs break-words text-muted-foreground">
                                    {t("adminDisk.cleanupDialog.blocked", {
                                      names: item.blockedBy
                                        .filter((key) => !picked.has(key))
                                        .map((key) => names.get(key) ?? key)
                                        .join(", "),
                                    })}
                                  </span>
                                ) : null}
                              </span>
                              {item.sizeBytes !== null ? (
                                <span className="shrink-0 text-[13px] leading-5 font-medium tabular-nums">
                                  {formatDiskBytes(item.sizeBytes)}
                                </span>
                              ) : null}
                            </label>
                          </li>
                        )
                      })}
                    </ul>
                  </fieldset>
                )
              })}
            </div>
          </>
        )}

        <DialogFooter className="sm:items-center">
          {candidates !== null ? (
            <div className="min-w-0 sm:mr-auto">
              <p
                aria-live="polite"
                className="text-[13px] font-medium tabular-nums"
              >
                {t("adminDisk.cleanupDialog.selected", {
                  count: selected.length,
                  bytes: formatDiskBytes(
                    selected.reduce(
                      (sum, item) => sum + (item.sizeBytes ?? 0),
                      0
                    )
                  ),
                })}
              </p>
              <p className="text-xs text-muted-foreground">
                {t("adminDisk.cleanupDialog.sizeHint")}
              </p>
            </div>
          ) : null}
          <DialogClose asChild>
            <Button type="button" variant="outline" disabled={pending}>
              {t("common:cancel")}
            </Button>
          </DialogClose>
          <Button
            type="button"
            variant="destructive"
            loading={pending}
            disabled={selected.length === 0}
            onClick={() => void submit()}
          >
            <RiEraserLine />
            {t("adminDisk.cleanupDialog.submit")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function Checkbox({
  indeterminate = false,
  onChange,
  className,
  ...props
}: {
  checked: boolean
  indeterminate?: boolean
  disabled: boolean
  onChange: (checked: boolean) => void
  className?: string
}): React.JSX.Element {
  const ref = React.useRef<HTMLInputElement>(null)
  React.useEffect(() => {
    if (ref.current) ref.current.indeterminate = indeterminate
  }, [indeterminate])
  return (
    <input
      {...props}
      ref={ref}
      type="checkbox"
      onChange={(event) => onChange(event.target.checked)}
      className={cn(
        "size-4 shrink-0 cursor-[inherit] rounded accent-primary focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
        className
      )}
    />
  )
}

function toItems(
  candidates: Array<CleanupCandidate>,
  registryBytes: number | null,
  t: ReturnType<typeof useTranslation<"monitoring">>["t"]
): Array<CleanupItem> {
  const caches: Array<CleanupItem> = []
  const items: Array<CleanupItem> = []
  for (const candidate of candidates) {
    if (candidate.kind === "build_cache") {
      caches.push(cacheItem("docker", candidate.sizeBytes, t))
      continue
    }
    const untagged =
      candidate.kind === "images" && candidate.name === candidate.id
    items.push({
      key: `${candidate.kind}:${candidate.id}`,
      group: candidate.kind,
      id: candidate.id,
      name: untagged ? t("adminDisk.cleanupDialog.untagged") : candidate.name,
      sizeBytes: candidate.kind === "networks" ? null : candidate.sizeBytes,
      detail: untagged
        ? candidate.id.replace("sha256:", "").slice(0, 12)
        : candidate.image,
      blockedBy: candidate.blockedBy.map(containerKey),
    })
  }
  caches.push(cacheItem("registry", registryBytes, t))
  // Ploydok's own caches live outside Docker's inventory and have no size.
  caches.push(cacheItem("local", null, t), cacheItem("buildkit", null, t))
  return [...items, ...caches]
}

function cacheItem(
  id: DockerCleanupSelection["caches"][number],
  sizeBytes: number | null,
  t: ReturnType<typeof useTranslation<"monitoring">>["t"]
): CleanupItem {
  return {
    key: `caches:${id}`,
    group: "caches",
    id,
    name: t(`adminDisk.cleanupDialog.caches.${id}`),
    sizeBytes,
    detail: "",
    blockedBy: [],
  }
}
