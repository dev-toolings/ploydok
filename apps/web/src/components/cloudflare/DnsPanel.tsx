// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { useTranslation } from "react-i18next"
import { RiAddLine, RiDeleteBinLine, RiEditLine } from "@remixicon/react"
import {
  CloudflareDnsTypeSchema,
  CloudflareRecordSchema,
} from "@ploydok/shared"
import { Button } from "@workspace/ui/components/button"
import { Badge } from "@workspace/ui/components/badge"
import { Switch } from "@workspace/ui/components/switch"
import { Label } from "@workspace/ui/components/label"
import { Skeleton } from "@workspace/ui/components/skeleton"
import { useCloudflareAction, useDnsRecords } from "../../lib/cloudflare"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../i18n/dialog"
import { ShellPanel } from "../layout/AppShell"
import { Choice, Confirmation, Problem, TextField } from "./Controls"
import type { CloudflareDnsRecord, CloudflareZone } from "@ploydok/shared"

type DnsProps = { org: string; zone: CloudflareZone }
type Editor =
  { kind: "new" } | { kind: "edit" | "delete"; item: CloudflareDnsRecord }

function RecordDialog({
  org,
  zone,
  editor,
  close,
}: DnsProps & { editor: Editor; close: () => void }) {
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
      <Confirmation
        title={t("deleteDns", { name: editor.item.name })}
        description={t("deleteDnsHint", {
          type: editor.item.type,
          zone: zone.name,
        })}
        confirm={t("common:delete")}
        destructive
        pending={mutation.isPending}
        error={mutation.error}
        onClose={close}
        onConfirm={() =>
          mutation.mutate(
            {
              method: "DELETE",
              path,
              body: original!,
              success: "recordRemoved",
            },
            { onSuccess: close }
          )
        }
      >
        <p className="max-h-36 overflow-auto rounded-lg bg-muted p-3 font-mono text-xs break-all">
          {editor.item.content}
        </p>
      </Confirmation>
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
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {review ? t("reviewDns") : t(row ? "editDns" : "addDns")}
          </DialogTitle>
          <DialogDescription>
            {t("dnsScope", { zone: zone.name })}
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-4"
          onSubmit={submit}
          onChange={() => {
            setInvalid(false)
            mutation.reset()
          }}
        >
          {review ? (
            <div className="space-y-3 rounded-lg bg-panel-inset p-4 text-sm">
              <div className="flex items-center gap-2">
                <Badge variant="outline">{type}</Badge>
                <span className="font-medium break-all">{fullName}</span>
              </div>
              {row && (
                <p className="text-xs break-all text-muted-foreground">
                  {t("previous", { value: row.content })}
                </p>
              )}
              <p className="font-mono text-xs break-all">{content}</p>
              <p>
                {t(proxied ? "proxied" : "dnsOnly")} · {t("ttl")}{" "}
                {proxied || ttl === "1" ? t("auto") : ttl}
                {type === "MX" && " · " + t("priority") + " " + priority}
              </p>
            </div>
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
                  type="number"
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
                    type="number"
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
                    <Label htmlFor="cf-proxy">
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

export function DnsPanel({ org, zone }: DnsProps) {
  const { t } = useTranslation(["cloudflare", "common"])
  const records = useDnsRecords(org, zone.id)
  const [search, setSearch] = React.useState("")
  const [editor, setEditor] = React.useState<Editor | null>(null)
  const addButton = React.useRef<HTMLButtonElement>(null)
  const shown =
    records.data?.filter((record) =>
      [record.type, record.name, record.content]
        .join(" ")
        .toLowerCase()
        .includes(search.trim().toLowerCase())
    ) ?? []
  return (
    <ShellPanel
      title={t("dnsTitle", { zone: zone.name })}
      description={t("dnsHint")}
      action={
        <Button
          ref={addButton}
          type="button"
          size="sm"
          onClick={() => setEditor({ kind: "new" })}
        >
          <RiAddLine aria-hidden="true" />
          {t("addDns")}
        </Button>
      }
    >
      <div className="space-y-4">
        <TextField
          type="search"
          value={search}
          label={t("search")}
          placeholder={t("searchHint")}
          onChange={(e) => setSearch(e.target.value)}
        />
        {records.isLoading ? (
          <Skeleton aria-busy="true" className="h-28 w-full" />
        ) : records.error ? (
          <Problem
            error={records.error}
            retry={() => void records.refetch()}
            busy={records.isFetching}
          />
        ) : !shown.length ? (
          <p
            className="rounded-xl bg-panel-inset p-6 text-center text-sm text-muted-foreground"
            role="status"
          >
            {t(search ? "noSearch" : "noRecords")}
          </p>
        ) : (
          <ul className="divide-y divide-border">
            {shown.map((record) => (
              <li
                key={record.id}
                className="grid min-w-0 items-center gap-3 py-3 md:grid-cols-[4rem_1fr_1.4fr_8rem_5.5rem]"
              >
                <Badge className="font-mono" variant="outline">
                  {record.type}
                </Badge>
                <span className="font-medium break-all">{record.name}</span>
                <span className="max-h-28 overflow-auto font-mono text-xs break-all text-muted-foreground">
                  {record.content}
                </span>
                <div>
                  <p>{t(record.proxied ? "proxied" : "dnsOnly")}</p>
                  <span className="text-xs text-muted-foreground">
                    {t("ttl")} {record.ttl === 1 ? t("auto") : record.ttl}
                  </span>
                </div>
                {CloudflareDnsTypeSchema.safeParse(record.type).success ? (
                  <div className="flex gap-1">
                    <Button
                      type="button"
                      variant="outline"
                      size="icon-sm"
                      aria-label={t("editNamed", { name: record.name })}
                      onClick={() => setEditor({ kind: "edit", item: record })}
                    >
                      <RiEditLine aria-hidden="true" />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      className="text-destructive"
                      aria-label={t("deleteDns", { name: record.name })}
                      onClick={() =>
                        setEditor({ kind: "delete", item: record })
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
              </li>
            ))}
          </ul>
        )}
      </div>
      {editor && (
        <RecordDialog
          org={org}
          zone={zone}
          editor={editor}
          close={() => {
            setEditor(null)
            if (editor.kind === "delete") addButton.current?.focus()
          }}
        />
      )}
    </ShellPanel>
  )
}
