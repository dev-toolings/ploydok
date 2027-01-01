// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { useTranslation } from "react-i18next"
import {
  RiAddLine,
  RiDeleteBinLine,
  RiEditLine,
  RiRefreshLine,
  RiSearchLine,
} from "@remixicon/react"
import {
  CloudflareDnsTypeSchema,
  CloudflareRecordSchema,
} from "@ploydok/shared"
import { toast } from "sonner"
import { TableFrame } from "@workspace/ui/components/table-frame"
import { Input } from "@workspace/ui/components/input"
import { Button } from "@workspace/ui/components/button"
import { Badge } from "@workspace/ui/components/badge"
import { Switch } from "@workspace/ui/components/switch"
import { Label } from "@workspace/ui/components/label"
import { Skeleton } from "@workspace/ui/components/skeleton"
import { cloudflareMessage, useCloudflareAction } from "../../lib/cloudflare"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../i18n/dialog"
import { DeleteDialog } from "../i18n/delete-dialog"
import { usePendingAction } from "../../lib/hooks/use-pending-action"
import { Choice, Problem, TextField } from "./Controls"
import type { useDnsRecords } from "../../lib/cloudflare"
import type {
  CloudflareDnsInput,
  CloudflareDnsRecord,
  CloudflareZone,
} from "@ploydok/shared"

type DnsProps = { org: string; zone: CloudflareZone }
type Editor =
  { kind: "new" } | { kind: "edit" | "delete"; item: CloudflareDnsRecord }

function RecordReview({
  row,
  record,
}: {
  row: CloudflareDnsRecord | null
  record: CloudflareDnsInput
}) {
  const { t } = useTranslation("cloudflare")
  const ttl = (value: number) =>
    value === 1 ? t("auto") : t("dnsPanel.seconds", { ttl: value })
  const fields = [
    { label: t("hostname"), before: row?.name, after: record.name },
    { label: t("value"), before: row?.content, after: record.content },
    { label: t("ttl"), before: row && ttl(row.ttl), after: ttl(record.ttl) },
    {
      label: t("dnsPanel.proxy"),
      before: row && t(row.proxied ? "proxied" : "dnsOnly"),
      after: t(record.proxied ? "proxied" : "dnsOnly"),
    },
  ]
  if (record.type === "MX")
    fields.push({
      label: t("priority"),
      before: row?.priority?.toString(),
      after: String(record.priority),
    })
  return (
    <dl className="divide-y divide-border rounded-xl bg-panel px-3 text-sm [overflow-wrap:anywhere]">
      <div className="flex items-center justify-between py-2">
        <dt className="text-muted-foreground">{t("type")}</dt>
        <dd>
          <Badge variant="outline">{record.type}</Badge>
        </dd>
      </div>
      {fields.map(({ label, before, after }) => {
        const changed = before != null && before !== after
        return (
          <div
            key={label}
            className="flex flex-wrap justify-between gap-x-3 gap-y-1 py-2"
          >
            <dt className="text-muted-foreground">{label}</dt>
            {changed ? (
              <dd className="grid w-full grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
                <span className="text-muted-foreground">
                  {t("dnsPanel.before")}
                </span>
                <span className="whitespace-pre-wrap">{before}</span>
                <span className="font-medium">{t("dnsPanel.after")}</span>
                <strong className="font-semibold whitespace-pre-wrap">
                  {after}
                </strong>
              </dd>
            ) : (
              <dd className="font-medium whitespace-pre-wrap">{after}</dd>
            )}
          </div>
        )
      })}
    </dl>
  )
}

function RecordDialog({
  org,
  zone,
  editor,
  close,
  returnFocus,
  heading,
}: DnsProps & {
  editor: Editor
  close: () => void
  returnFocus: React.RefObject<HTMLElement | null>
  heading: React.RefObject<HTMLElement | null>
}) {
  const { t } = useTranslation(["cloudflare", "common"])
  const row = editor.kind === "new" ? null : editor.item
  const [type, setType] = React.useState(row?.type ?? "A")
  const [name, setName] = React.useState(row?.name ?? "")
  const [content, setContent] = React.useState(row?.content ?? "")
  const [ttl, setTtl] = React.useState(String(row?.ttl ?? 1))
  const [priority, setPriority] = React.useState(String(row?.priority ?? 10))
  const [proxied, setProxied] = React.useState(row?.proxied ?? false)
  const [review, setReview] = React.useState(false)
  const [invalid, setInvalid] = React.useState(false)
  const mutation = useCloudflareAction(org)
  const path = "/zones/" + zone.id + "/records" + (row ? "/" + row.id : "")
  const original = row
    ? { confirm: row.name, modified_on: row.modified_on }
    : null
  const proxyAllowed = ["A", "AAAA", "CNAME"].includes(type)
  const entered = name.trim().replace(/\.$/, "").toLowerCase()
  const fullName =
    entered === "@"
      ? zone.name
      : !entered.includes(".") && entered
        ? entered + "." + zone.name
        : entered
  const record = CloudflareRecordSchema.safeParse({
    type,
    name: fullName,
    content,
    ttl: proxied ? 1 : Number(ttl),
    proxied,
    ...(type === "MX" ? { priority: Number(priority) } : {}),
  })
  if (editor.kind === "delete")
    return (
      <DeleteDialog
        kind="dnsRecord"
        name={editor.item.name}
        description={t("deleteDnsHint", {
          type: editor.item.type,
          zone: zone.name,
        })}
        open
        onOpenChange={(open) => {
          if (!open) close()
        }}
        errorMessage={cloudflareMessage}
        returnFocus={returnFocus}
        onConfirm={async () => {
          await mutation.mutateAsync({
            method: "DELETE",
            path,
            body: original!,
            success: "recordRemoved",
          })
          returnFocus.current = heading.current
        }}
      >
        <p className="max-h-36 overflow-auto rounded-lg bg-muted p-3 font-mono text-xs break-all">
          {editor.item.content}
        </p>
      </DeleteDialog>
    )
  const submit = (event: React.FormEvent) => {
    event.preventDefault()
    if (
      !record.success ||
      (fullName !== zone.name && !fullName.endsWith("." + zone.name))
    ) {
      setInvalid(true)
      return
    }
    if (!review) {
      setReview(true)
      return
    }
    mutation.mutate(
      {
        method: row ? "PATCH" : "POST",
        path,
        body: row ? { ...original, record: record.data } : record.data,
        success: "recordSaved",
      },
      { onSuccess: close }
    )
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !mutation.isPending) close()
      }}
    >
      <DialogContent
        className="max-h-[90dvh] overflow-y-auto [overflow-wrap:anywhere] sm:max-w-lg max-sm:[&_button:not([role=switch])]:min-h-11 max-sm:[&_input]:h-11 max-sm:[&>[data-slot=dialog-close]]:size-11"
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          const target = returnFocus.current
          ;(target?.isConnected ? target : heading.current)?.focus()
        }}
      >
        <DialogHeader>
          <DialogTitle className="pr-7">
            {review ? t("reviewDns") : t(row ? "editDns" : "addDns")}
          </DialogTitle>
          <DialogDescription>
            {t("dnsScope", { zone: zone.name })}
          </DialogDescription>
        </DialogHeader>
        <form
          className="min-w-0 space-y-4"
          onSubmit={submit}
          onChange={() => {
            setInvalid(false)
            mutation.reset()
          }}
        >
          {review && record.success ? (
            <RecordReview row={row} record={record.data} />
          ) : (
            <>
              <div className="grid gap-3 sm:grid-cols-[7rem_1fr]">
                <Choice
                  label={t("type")}
                  value={type}
                  disabled={!!row}
                  options={CloudflareDnsTypeSchema.options.map((value) => ({
                    value,
                    label: value,
                  }))}
                  onChange={(value) => {
                    setType(value)
                    setProxied(false)
                    setInvalid(false)
                  }}
                />
                <TextField
                  label={t("hostname")}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder={t("dnsNameExample", { zone: zone.name })}
                  required
                />
              </div>
              <TextField
                label={t("value")}
                value={content}
                required
                maxLength={4096}
                onChange={(e) => setContent(e.target.value)}
                hint={t("recordHelp." + type)}
              />
              <div className="grid gap-3 sm:grid-cols-2">
                <TextField
                  label={t("ttl")}
                  numeric
                  value={proxied ? "1" : ttl}
                  onChange={(e) => setTtl(e.target.value)}
                  disabled={proxied}
                  required
                  min={1}
                  max={86400}
                  hint={t("ttlHint")}
                />
                {type === "MX" && (
                  <TextField
                    label={t("priority")}
                    numeric
                    value={priority}
                    min={0}
                    max={65535}
                    onChange={(e) => setPriority(e.target.value)}
                    required
                  />
                )}
                {proxyAllowed && (
                  <div className="flex items-center gap-2">
                    <Switch
                      id="cf-proxy"
                      checked={proxied}
                      onCheckedChange={setProxied}
                    />
                    <Label htmlFor="cf-proxy" className="max-sm:min-h-11">
                      {t(proxied ? "proxied" : "dnsOnly")}
                    </Label>
                  </div>
                )}
              </div>
              {invalid && (
                <p className="text-sm text-destructive" role="alert">
                  {t("invalidDns", { zone: zone.name })}
                </p>
              )}
            </>
          )}
          <Problem error={mutation.error} />
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={mutation.isPending}
              onClick={() => (review ? setReview(false) : close())}
            >
              {review ? t("back") : t("common:cancel")}
            </Button>
            <Button type="submit" loading={mutation.isPending}>
              {review ? t("publishDns") : t("reviewDns")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export function DnsPanel({
  org,
  zone,
  zones,
  records,
  onZoneChange,
  refreshZones,
}: DnsProps & {
  zones: Array<CloudflareZone>
  records: ReturnType<typeof useDnsRecords>
  onZoneChange: (id: string) => void
  refreshZones: () => Promise<unknown>
}) {
  const { t } = useTranslation(["cloudflare", "common"])
  const [search, setSearch] = React.useState("")
  const [editor, setEditor] = React.useState<Editor | null>(null)
  const heading = React.useRef<HTMLHeadingElement>(null)
  const returnFocus = React.useRef<HTMLElement>(null)
  const input = React.useRef<HTMLInputElement>(null)
  const open = (trigger: HTMLButtonElement, next: Editor) => {
    returnFocus.current = trigger
    setEditor(next)
  }
  const refresh = usePendingAction(async () => {
    const results = await Promise.allSettled([
      refreshZones(),
      records.refetch(),
    ])
    // Query refetch resolves with an error result by default.
    const failed = results.some(
      (result) =>
        result.status === "rejected" ||
        (result.value &&
          typeof result.value === "object" &&
          "error" in result.value &&
          result.value.error)
    )
    if (failed) toast.error(t("dnsPanel.failed"))
    else toast.success(t("dnsPanel.refreshed"))
  })
  const query = search.trim().toLowerCase()
  const shown =
    records.data?.filter((record) =>
      [record.type, record.name, record.content].some((value) =>
        value.toLowerCase().includes(query)
      )
    ) ?? []
  return (
    <section className="@container min-w-0 space-y-3">
      <h2 ref={heading} tabIndex={-1} className="text-sm font-medium">
        {t("dnsPanel.title")}
      </h2>
      <div className="space-y-3 rounded-2xl bg-panel p-3 @2xl:p-4">
        <div className="flex flex-wrap items-end gap-x-3 gap-y-1">
          <div className="min-w-0 basis-full @lg:max-w-sm @lg:flex-1 [&_[data-slot=select-trigger]]:h-11 @2xl:[&_[data-slot=select-trigger]]:h-8">
            <Choice
              label={t("zone")}
              value={zone.id}
              onChange={onZoneChange}
              disabled={refresh.pending}
              options={zones.map((z) => ({ value: z.id, label: z.name }))}
            />
          </div>
          <div className="flex min-h-11 min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground @2xl:min-h-8">
            <Badge variant="outline" className="bg-panel-inset">
              {zone.status === "active" ? t("active") : t("notActive")}
            </Badge>
            {zone.plan && (
              <span className="[overflow-wrap:anywhere]">{zone.plan}</span>
            )}
          </div>
          <Button
            type="button"
            className="ml-auto size-11 @lg:h-8 @lg:w-auto"
            variant="ghost"
            onClick={() => void refresh.run()}
            loading={refresh.pending}
            aria-label={t("dnsPanel.refresh")}
            title={t("dnsPanel.refresh")}
          >
            <RiRefreshLine aria-hidden="true" />
            <span className="hidden @lg:inline">{t("common:refresh")}</span>
          </Button>
        </div>
        <div className="flex flex-col gap-2 @lg:flex-row @lg:items-center @lg:justify-between">
          <div className="relative min-w-0 flex-1 @lg:max-w-sm">
            <RiSearchLine
              aria-hidden="true"
              className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              ref={input}
              type="search"
              value={search}
              aria-label={t("search")}
              placeholder={t("searchHint")}
              className="h-11 pl-9 @2xl:h-8"
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          <Button
            type="button"
            className="h-11 @2xl:h-8"
            onClick={(e) => open(e.currentTarget, { kind: "new" })}
          >
            <RiAddLine aria-hidden="true" />
            {t("addDns")}
          </Button>
        </div>
        {records.isLoading ? (
          <Skeleton aria-busy="true" className="h-28 w-full" />
        ) : records.error ? (
          <Problem error={records.error} />
        ) : !shown.length ? (
          <div
            className="space-y-2 rounded-xl bg-panel-inset p-5 text-center text-sm text-muted-foreground"
            role="status"
          >
            <p>{t(query ? "noSearch" : "noRecords")}</p>
            {query ? (
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  setSearch("")
                  input.current?.focus()
                }}
              >
                {t("dnsPanel.clear")}
              </Button>
            ) : (
              <p>{t("dnsPanel.empty")}</p>
            )}
          </div>
        ) : (
          <TableFrame>
            <table
              aria-label={t("dnsPanel.title")}
              className="block w-full table-fixed text-left text-sm @2xl:table"
            >
              <thead className="sr-only text-xs text-muted-foreground @2xl:not-sr-only [&_th]:px-3 [&_th]:py-2 [&_th]:font-medium">
                <tr>
                  <th scope="col" className="w-22">
                    {t("type")}
                  </th>
                  <th scope="col">{t("hostname")}</th>
                  <th scope="col">{t("value")}</th>
                  <th scope="col" className="w-34">
                    {t("dnsPanel.proxy")} / {t("ttl")}
                  </th>
                  <th scope="col" className="w-26 text-right">
                    {t("common:actions")}
                  </th>
                </tr>
              </thead>
              <tbody className="block divide-y divide-border @2xl:table-row-group">
                {shown.map((record) => {
                  const priority =
                    record.type === "MX" && record.priority != null
                      ? t("priority") + " " + record.priority
                      : ""
                  const name = [
                    record.type,
                    record.name,
                    record.content,
                    priority,
                  ]
                    .filter(Boolean)
                    .join(" · ")
                  return (
                    <tr
                      key={record.id}
                      className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1 p-3 [overflow-wrap:anywhere] @2xl:table-row @2xl:[&>td]:p-3"
                    >
                      <td>
                        <Badge variant="outline">{record.type}</Badge>
                      </td>
                      <td className="col-span-2 font-medium">{record.name}</td>
                      <td className="col-span-3">
                        <p className="max-h-28 overflow-auto font-mono text-xs leading-5 whitespace-pre-wrap">
                          {record.content}
                        </p>
                        {priority && (
                          <p className="text-xs leading-5 text-muted-foreground">
                            {priority}
                          </p>
                        )}
                      </td>
                      <td className="col-span-2 text-xs leading-5 text-muted-foreground">
                        <p>{t(record.proxied ? "proxied" : "dnsOnly")}</p>
                        <p>
                          {t("ttl")}{" "}
                          {record.ttl === 1
                            ? t("auto")
                            : t("dnsPanel.seconds", { ttl: record.ttl })}
                        </p>
                      </td>
                      <td className="justify-self-end text-right">
                        {CloudflareDnsTypeSchema.safeParse(record.type)
                          .success ? (
                          <div className="flex justify-end gap-1">
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-sm"
                              className="size-11 @2xl:size-8"
                              aria-label={t("editNamed", { name })}
                              onClick={(e) =>
                                open(e.currentTarget, {
                                  kind: "edit",
                                  item: record,
                                })
                              }
                            >
                              <RiEditLine aria-hidden="true" />
                            </Button>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-sm"
                              className="size-11 hover:text-destructive @2xl:size-8"
                              aria-label={t("deleteDns", { name })}
                              onClick={(e) =>
                                open(e.currentTarget, {
                                  kind: "delete",
                                  item: record,
                                })
                              }
                            >
                              <RiDeleteBinLine aria-hidden="true" />
                            </Button>
                          </div>
                        ) : (
                          <span className="text-xs text-muted-foreground">
                            {t("readOnly")}
                          </span>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </TableFrame>
        )}
      </div>
      {editor && (
        <RecordDialog
          org={org}
          zone={zone}
          editor={editor}
          close={() => setEditor(null)}
          returnFocus={returnFocus}
          heading={heading}
        />
      )}
    </section>
  )
}
