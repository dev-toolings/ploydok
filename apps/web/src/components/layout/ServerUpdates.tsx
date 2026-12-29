// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { useTranslation } from "react-i18next"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  RiArrowRightLine,
  RiArrowRightUpLine,
  RiCheckboxCircleLine,
  RiDownloadCloud2Line,
  RiErrorWarningLine,
  RiLoader4Line,
  RiRefreshLine,
  RiTimeLine,
} from "@remixicon/react"
import { Button } from "@workspace/ui/components/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "../i18n/dialog"
import { apiFetch } from "../../lib/api/client"
import { usePendingAction } from "../../lib/hooks/use-pending-action"

type Release = {
  available: true
  current: string
  latest: string | null
  target: string | null
  checkedAt: string | null
  changes: Array<string>
  auto: boolean
  phase: "idle" | "checking" | "preparing" | "ready" | "installing" | "failed"
  reason: "busy" | "check" | "prepare" | "install" | null
}
type Result = Release | { available: false }
type Action =
  | { action: "check" }
  | { action: "auto"; enabled: boolean }
  | { action: "install"; version: string }
const path = "/admin/server-updates"
const queryKey = ["server-updates"]
function working(phase?: Release["phase"]) {
  return phase === "checking" || phase === "preparing" || phase === "installing"
}

export function ServerUpdates(): React.JSX.Element {
  const { t, i18n } = useTranslation("common")
  const [open, setOpen] = React.useState(false)
  const [confirm, setConfirm] = React.useState<string | null>(null)
  const [queued, setQueued] = React.useState<"check" | "install" | null>(null)
  const [loaded, setLoaded] = React.useState<string | null>(null)
  const dirty = React.useRef(false)
  const client = useQueryClient()
  const query = useQuery({
    queryKey,
    queryFn: () => apiFetch<Result>(path),
    retry: false,
    refetchInterval: ({ state }) =>
      queued || (state.data?.available && working(state.data.phase))
        ? 2500
        : open
          ? 15000
          : 60000,
  })
  const release = query.data?.available ? query.data : null
  const updated = !!(loaded && release && release.current !== loaded)
  const installing = queued === "install" || release?.phase === "installing"
  const busy = !!queued || working(release?.phase)
  const ready =
    release?.phase === "ready" && release.target && !busy
      ? release.target
      : null
  const mutation = useMutation({
    mutationFn: (body: Action) =>
      apiFetch<Release>(path, { method: "POST", body }),
    onSuccess: (result, body) => {
      client.setQueryData(queryKey, result)
      if (body.action !== "auto") setQueued(body.action)
      setConfirm(null)
    },
    onSettled: () => client.invalidateQueries({ queryKey }),
  })
  const reload = usePendingAction(
    () => {
      window.location.reload()
      return Promise.resolve()
    },
    { keepPendingOnSuccess: true }
  )

  React.useEffect(() => {
    if (release && !loaded) setLoaded(release.current)
  }, [release, loaded])

  React.useEffect(() => {
    if (!queued) return
    if (working(release?.phase) || updated || release?.phase === "failed") {
      setQueued(null)
      return
    }
    const timer = window.setTimeout(() => setQueued(null), 8000)
    return () => window.clearTimeout(timer)
  }, [queued, release?.phase, updated])

  React.useEffect(() => {
    const markDirty = () => {
      dirty.current = true
    }
    document.addEventListener("input", markDirty, true)
    return () => document.removeEventListener("input", markDirty, true)
  }, [])

  React.useEffect(() => {
    if (!updated || !open) return
    const timer = window.setTimeout(() => {
      if (
        !dirty.current &&
        !document.hidden &&
        !document.activeElement?.matches(
          "input,textarea,[contenteditable=true]"
        )
      )
        window.location.reload()
    }, 2500)
    return () => window.clearTimeout(timer)
  }, [updated, open])

  const failed = query.isError || release?.phase === "failed"
  const phase = updated
    ? "complete"
    : installing
      ? query.isError
        ? "reconnecting"
        : "installing"
      : queued
        ? "checking"
        : release?.phase === "idle" && !release.checkedAt
          ? "unchecked"
          : release?.phase
  const showStatus = updated || busy || failed
  const availableVersion = showStatus ? null : ready
  const label = availableVersion
    ? t("serverUpdates.available", { version: availableVersion })
    : t("serverUpdates.title")
  const pending = mutation.isPending ? mutation.variables.action : null
  const Icon = busy
    ? RiLoader4Line
    : failed
      ? RiErrorWarningLine
      : updated || phase === "idle"
        ? RiCheckboxCircleLine
        : RiDownloadCloud2Line
  return (
    <Dialog
      open={open}
      onOpenChange={(value) => {
        setOpen(value)
        setConfirm(null)
        if (!mutation.isPending) mutation.reset()
        if (value) void query.refetch()
      }}
    >
      <DialogTrigger asChild>
        <Button
          size="icon"
          variant={availableVersion ? "default" : "ghost"}
          title={label}
          aria-label={label}
          className={
            showStatus ? "relative gap-1.5 xl:w-auto xl:px-2" : "relative"
          }
        >
          <RiDownloadCloud2Line aria-hidden="true" className="size-[18px]" />
          {availableVersion ? (
            <span
              aria-hidden="true"
              className="pointer-events-none absolute -top-1 -right-1 flex size-4 items-center justify-center rounded-full bg-red-500 text-[10px] leading-none font-semibold text-white ring-2 ring-background"
            >
              1
            </span>
          ) : showStatus ? (
            <>
              <span className="absolute top-1 right-1 size-2 rounded-full bg-primary ring-2 ring-background xl:static xl:ring-0" />
              <span className="hidden text-xs xl:inline">
                {t("serverUpdates.short")}
              </span>
            </>
          ) : null}
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[calc(100dvh-2rem)] gap-5 overflow-y-auto p-5 sm:max-w-[28rem]">
        <DialogHeader>
          <DialogTitle>{t("serverUpdates.title")}</DialogTitle>
          <DialogDescription>
            {t("serverUpdates.description")}
          </DialogDescription>
        </DialogHeader>
        {release && phase ? (
          <>
            <div className="space-y-2" role="status" aria-live="polite">
              <div className="flex items-center gap-2 text-sm font-medium">
                <Icon
                  className={
                    busy
                      ? "size-5 animate-spin text-primary"
                      : failed
                        ? "size-5 text-destructive"
                        : "size-5 text-primary"
                  }
                />
                {t("serverUpdates.phase." + phase)}
              </div>
              <div className="flex flex-wrap items-center gap-2 pl-7 text-sm text-muted-foreground">
                <span>Ploydok v{release.current}</span>
                {release.target && release.target !== release.current && (
                  <>
                    <RiArrowRightLine aria-hidden="true" />
                    <span className="font-medium text-foreground">
                      v{release.target}
                    </span>
                  </>
                )}
              </div>
              {release.checkedAt && (
                <p className="pl-7 text-xs text-muted-foreground">
                  {t("serverUpdates.lastCheck", {
                    time: new Date(release.checkedAt).toLocaleString(
                      i18n.language,
                      { dateStyle: "medium", timeStyle: "short" }
                    ),
                  })}
                </p>
              )}
              {release.reason && (
                <p className="pl-7 text-sm text-destructive">
                  {t("serverUpdates.reason." + release.reason)}
                </p>
              )}
            </div>
            {release.latest && release.latest !== release.current && (
              <section className="space-y-2 border-t pt-4">
                <a
                  className="inline-flex items-center gap-1 text-sm font-medium hover:underline"
                  target="_blank"
                  rel="noreferrer"
                  href={
                    "https://github.com/dev-toolings/ploydok/releases/tag/v" +
                    release.latest
                  }
                >
                  {t("serverUpdates.notes", { version: release.latest })}
                  <RiArrowRightUpLine className="size-4" />
                </a>
                {release.changes.length > 0 && (
                  <ul className="list-disc space-y-1.5 pl-5 text-[13px] break-words text-muted-foreground">
                    {release.changes.map((message, index) => (
                      <li key={index}>{message}</li>
                    ))}
                  </ul>
                )}
              </section>
            )}
            {confirm && confirm === ready ? (
              <div className="space-y-3 border-t pt-4">
                <p className="text-sm">
                  {t("serverUpdates.confirm", { version: confirm })}
                </p>
                <div className="flex flex-wrap justify-end gap-2">
                  <Button
                    variant="ghost"
                    disabled={!!pending}
                    onClick={() => setConfirm(null)}
                  >
                    {t("cancel")}
                  </Button>
                  <Button
                    loading={pending === "install"}
                    onClick={() =>
                      mutation.mutate({ action: "install", version: confirm })
                    }
                  >
                    {t("serverUpdates.install")}
                  </Button>
                </div>
              </div>
            ) : (
              <>
                <div className="flex items-start gap-3 border-t pt-4">
                  <RiTimeLine
                    className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                    aria-hidden="true"
                  />
                  <div className="flex-1 space-y-1">
                    <p className="text-sm font-medium">
                      {t("serverUpdates.automatic")}
                    </p>
                    <p className="text-xs leading-relaxed text-muted-foreground">
                      {t("serverUpdates.policy")}
                    </p>
                  </div>
                  <Button
                    variant="outline"
                    size="xs"
                    aria-pressed={release.auto}
                    loading={pending === "auto"}
                    disabled={installing || pending === "check"}
                    onClick={() =>
                      mutation.mutate({
                        action: "auto",
                        enabled: !release.auto,
                      })
                    }
                  >
                    {t(
                      release.auto
                        ? "serverUpdates.disable"
                        : "serverUpdates.enable"
                    )}
                  </Button>
                </div>
                <div className="flex flex-wrap justify-end gap-2">
                  {updated ? (
                    <Button
                      loading={reload.pending}
                      onClick={() => void reload.run()}
                    >
                      {t("serverUpdates.reload")}
                    </Button>
                  ) : (
                    <>
                      <Button
                        variant="outline"
                        loading={pending === "check" || (busy && !installing)}
                        disabled={installing || pending === "auto"}
                        onClick={() => mutation.mutate({ action: "check" })}
                      >
                        <RiRefreshLine />
                        {t("serverUpdates.check")}
                      </Button>
                      {(ready || installing) && (
                        <Button
                          loading={installing || pending === "install"}
                          disabled={pending === "auto" || pending === "check"}
                          onClick={() => setConfirm(ready)}
                        >
                          {t(
                            installing
                              ? "serverUpdates.phase.installing"
                              : "serverUpdates.review"
                          )}
                        </Button>
                      )}
                    </>
                  )}
                </div>
              </>
            )}
          </>
        ) : query.isPending ? (
          <p role="status">{t("loading")}</p>
        ) : query.data?.available === false ? (
          <p className="text-sm text-muted-foreground">
            {t("serverUpdates.unavailable")}
          </p>
        ) : null}
        {(mutation.isError || (query.isError && !installing)) && (
          <div className="flex items-center gap-2" role="alert">
            <p className="text-sm text-destructive">
              {t("serverUpdates.error")}
            </p>
            <Button
              variant="outline"
              loading={query.isFetching}
              onClick={() => {
                mutation.reset()
                void query.refetch()
              }}
            >
              {t("retry")}
            </Button>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
