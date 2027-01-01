// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { createFileRoute } from "@tanstack/react-router"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useTranslation } from "react-i18next"
import { RiAddLine } from "@remixicon/react"
import { toast } from "sonner"
import { WEBHOOK_EVENTS } from "@ploydok/shared"
import { Badge } from "@workspace/ui/components/badge"
import { Button } from "@workspace/ui/components/button"
import { Checkbox } from "@workspace/ui/components/checkbox"
import { Input } from "@workspace/ui/components/input"
import { Label } from "@workspace/ui/components/label"
import { Switch } from "@workspace/ui/components/switch"
import { Skeleton } from "@workspace/ui/components/skeleton"
import { ShellPage, ShellPanel } from "../../../../components/layout/AppShell"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../../../components/i18n/dialog"
import { DeleteDialog } from "../../../../components/i18n/delete-dialog"
import { createPageHead } from "../../../../lib/page-metadata"
import { useMembers } from "../../../../lib/memberships"
import { ApiError } from "../../../../lib/api/errors"
import { LocalDateTime } from "../../../../lib/time-zone"
import {
  createEventWebhook,
  deleteEventWebhook,
  listEventWebhooks,
  testEventWebhook,
  updateEventWebhook,
} from "../../../../lib/event-webhooks"
import type { EventWebhookSummary } from "../../../../lib/event-webhooks"
import type { WebhookEvent } from "@ploydok/shared"

export const Route = createFileRoute("/_authed/orgs/$orgSlug/event-webhooks")({
  head: createPageHead("webhooks"),
  component: EventWebhooksPage,
})

type EditorState =
  | { mode: "create" }
  | { mode: "edit"; webhook: EventWebhookSummary }

function EventWebhooksPage(): React.JSX.Element {
  const { t } = useTranslation("workspace")
  const { orgSlug } = Route.useParams()
  const queryClient = useQueryClient()
  const { data: membership } = useMembers(orgSlug)
  const isOwner = Boolean(
    membership?.members.some(
      (member) => member.is_me && member.role === "owner"
    )
  )
  const [editor, setEditor] = React.useState<EditorState | null>(null)
  const [createdSecret, setCreatedSecret] = React.useState<string | null>(null)
  const [deleting, setDeleting] = React.useState<EventWebhookSummary | null>(
    null
  )

  const {
    data: webhooks = [],
    isLoading,
    error,
  } = useQuery({
    queryKey: ["orgs", orgSlug, "event-webhooks"],
    queryFn: () => listEventWebhooks(orgSlug),
  })

  const invalidate = () =>
    queryClient.invalidateQueries({
      queryKey: ["orgs", orgSlug, "event-webhooks"],
    })

  return (
    <ShellPage
      title={t("webhooks.title")}
      description={t("webhooks.description")}
      actions={
        isOwner ? (
          <Button size="sm" onClick={() => setEditor({ mode: "create" })}>
            <RiAddLine className="h-4 w-4" />
            {t("webhooks.create")}
          </Button>
        ) : null
      }
    >
      <ShellPanel
        title={t("webhooks.title")}
        description={t("webhooks.panelDescription")}
      >
        {isLoading ? (
          <div className="space-y-3" aria-busy="true">
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-16 w-full" />
          </div>
        ) : error ? (
          <p
            className="rounded-md border border-destructive/30 px-4 py-3 text-sm text-destructive"
            role="alert"
          >
            {t("webhooks.loadFailed")}
          </p>
        ) : webhooks.length === 0 ? (
          <div className="rounded-lg border border-dashed border-panel-border bg-panel-inset px-6 py-12 text-center">
            <p className="text-sm font-semibold text-foreground">
              {t("webhooks.empty")}
            </p>
            <p className="mt-2 text-sm leading-6 text-muted-foreground">
              {t("webhooks.emptyHint")}
            </p>
          </div>
        ) : (
          <ul className="space-y-3">
            {webhooks.map((webhook) => (
              <WebhookRow
                key={webhook.id}
                webhook={webhook}
                orgSlug={orgSlug}
                isOwner={isOwner}
                onEdit={() => setEditor({ mode: "edit", webhook })}
                onDelete={() => setDeleting(webhook)}
                onChanged={invalidate}
              />
            ))}
          </ul>
        )}
      </ShellPanel>

      {editor && (
        <WebhookEditorDialog
          orgSlug={orgSlug}
          editor={editor}
          onClose={() => setEditor(null)}
          onSaved={async (secret) => {
            setEditor(null)
            if (secret) setCreatedSecret(secret)
            await invalidate()
          }}
        />
      )}

      <Dialog
        open={createdSecret !== null}
        onOpenChange={(open) => {
          if (!open) setCreatedSecret(null)
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t("webhooks.secretTitle")}</DialogTitle>
            <DialogDescription>{t("webhooks.secretHint")}</DialogDescription>
          </DialogHeader>
          <p className="break-all font-mono text-sm">{createdSecret}</p>
          <DialogFooter>
            <Button type="button" onClick={() => setCreatedSecret(null)}>
              {t("webhooks.secretDone")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <DeleteDialog
        kind="webhook"
        name={deleting?.name ?? ""}
        open={deleting !== null}
        onOpenChange={(open) => {
          if (!open) setDeleting(null)
        }}
        onConfirm={async () => {
          if (!deleting) return
          await deleteEventWebhook(orgSlug, deleting.id)
          toast.success(t("webhooks.deleted"))
          await invalidate()
        }}
      />
    </ShellPage>
  )
}

function WebhookRow({
  webhook,
  orgSlug,
  isOwner,
  onEdit,
  onDelete,
  onChanged,
}: {
  webhook: EventWebhookSummary
  orgSlug: string
  isOwner: boolean
  onEdit: () => void
  onDelete: () => void
  onChanged: () => Promise<unknown>
}): React.JSX.Element {
  const { t } = useTranslation("workspace")
  const toggle = useMutation({
    mutationFn: (enabled: boolean) =>
      updateEventWebhook(orgSlug, webhook.id, { enabled }),
    onSuccess: async () => {
      await onChanged()
    },
    onError: (err) => {
      toast.error(
        err instanceof ApiError ? err.message : t("webhooks.saveFailed")
      )
    },
  })
  const test = useMutation({
    mutationFn: () => testEventWebhook(orgSlug, webhook.id),
    onSuccess: (result) => {
      if (result.error || result.status >= 400 || result.status === 0) {
        toast.error(
          t("webhooks.testFailed", {
            status: result.status,
            error: result.error ?? "",
          })
        )
        return
      }
      toast.success(
        t("webhooks.testOk", {
          status: result.status,
          latency: result.latency_ms,
        })
      )
    },
    onError: (err) => {
      toast.error(
        err instanceof ApiError ? err.message : t("webhooks.testFailedGeneric")
      )
    },
  })

  return (
    <li className="rounded-lg border border-border px-4 py-3">
      <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <p className="truncate text-sm font-medium">{webhook.name}</p>
            <Badge variant={webhook.enabled ? "default" : "secondary"}>
              {webhook.enabled ? t("webhooks.enabled") : t("webhooks.disabled")}
            </Badge>
          </div>
          <p className="break-all font-mono text-xs text-muted-foreground">
            {webhook.url}
          </p>
          <p className="text-xs text-muted-foreground">
            {webhook.events.join(", ")}
          </p>
          <p className="text-xs text-muted-foreground">
            {webhook.last_triggered_at ? (
              <>
                {t("webhooks.lastTriggered")}{" "}
                <LocalDateTime value={webhook.last_triggered_at} />
              </>
            ) : (
              t("webhooks.neverTriggered")
            )}
            {webhook.last_response_status != null
              ? ` · ${t("webhooks.lastStatus", {
                  status: webhook.last_response_status,
                })}`
              : null}
          </p>
          {webhook.last_error ? (
            <p className="text-xs text-destructive">{webhook.last_error}</p>
          ) : null}
        </div>
        {isOwner ? (
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-2">
              <Switch
                checked={webhook.enabled}
                disabled={toggle.isPending}
                onCheckedChange={(enabled) => toggle.mutate(enabled)}
                aria-label={t("webhooks.toggle", { name: webhook.name })}
              />
            </div>
            <Button
              size="sm"
              variant="outline"
              loading={test.isPending}
              onClick={() => test.mutate()}
            >
              {t("webhooks.test")}
            </Button>
            <Button size="sm" variant="outline" onClick={onEdit}>
              {t("webhooks.edit")}
            </Button>
            <Button size="sm" variant="destructive" onClick={onDelete}>
              {t("webhooks.delete")}
            </Button>
          </div>
        ) : null}
      </div>
    </li>
  )
}

function WebhookEditorDialog({
  orgSlug,
  editor,
  onClose,
  onSaved,
}: {
  orgSlug: string
  editor: EditorState
  onClose: () => void
  onSaved: (secret?: string) => Promise<void>
}): React.JSX.Element {
  const { t } = useTranslation("workspace")
  const ids = React.useId()
  const existing = editor.mode === "edit" ? editor.webhook : null
  const [name, setName] = React.useState(existing?.name ?? "")
  const [url, setUrl] = React.useState(existing?.url ?? "")
  const [events, setEvents] = React.useState<Array<WebhookEvent>>(
    existing?.events ?? ["deploy.succeeded"]
  )
  const save = useMutation({
    mutationFn: async () => {
      if (editor.mode === "create") {
        return createEventWebhook(orgSlug, { name, url, events })
      }
      return updateEventWebhook(orgSlug, editor.webhook.id, {
        name,
        url,
        events,
      })
    },
    onSuccess: async (result) => {
      toast.success(
        editor.mode === "create" ? t("webhooks.created") : t("webhooks.saved")
      )
      const secret =
        "secret" in result && typeof result.secret === "string"
          ? result.secret
          : undefined
      await onSaved(secret)
    },
    onError: (err) => {
      toast.error(
        err instanceof ApiError ? err.message : t("webhooks.saveFailed")
      )
    },
  })

  const toggleEvent = (event: WebhookEvent, checked: boolean) => {
    setEvents((current) =>
      checked
        ? [...current, event]
        : current.filter((item) => item !== event)
    )
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !save.isPending) onClose()
      }}
    >
      <DialogContent className="sm:max-w-lg">
        <form
          className="grid min-w-0 gap-4"
          onSubmit={(event) => {
            event.preventDefault()
            if (!save.isPending && name.trim() && url.trim() && events.length) {
              save.mutate()
            }
          }}
        >
          <DialogHeader>
            <DialogTitle>
              {editor.mode === "create"
                ? t("webhooks.create")
                : t("webhooks.edit")}
            </DialogTitle>
            <DialogDescription>{t("webhooks.editorHint")}</DialogDescription>
          </DialogHeader>
          <div className="grid gap-2">
            <Label htmlFor={`${ids}-name`}>{t("webhooks.name")}</Label>
            <Input
              id={`${ids}-name`}
              value={name}
              onChange={(event) => setName(event.target.value)}
              required
              maxLength={255}
            />
          </div>
          <div className="grid gap-2">
            <Label htmlFor={`${ids}-url`}>{t("webhooks.url")}</Label>
            <Input
              id={`${ids}-url`}
              type="url"
              value={url}
              onChange={(event) => setUrl(event.target.value)}
              required
            />
          </div>
          <fieldset className="grid gap-2">
            <legend className="text-sm font-medium">{t("webhooks.events")}</legend>
            <div className="grid gap-2 sm:grid-cols-2">
              {WEBHOOK_EVENTS.map((event) => {
                const checked = events.includes(event)
                return (
                  <label
                    key={event}
                    className="flex items-center gap-2 text-sm"
                  >
                    <Checkbox
                      checked={checked}
                      onCheckedChange={(value) =>
                        toggleEvent(event, value === true)
                      }
                    />
                    <span className="font-mono text-xs">{event}</span>
                  </label>
                )
              })}
            </div>
          </fieldset>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={onClose}
              disabled={save.isPending}
            >
              {t("webhooks.cancel")}
            </Button>
            <Button
              type="submit"
              loading={save.isPending}
              disabled={!name.trim() || !url.trim() || events.length === 0}
            >
              {editor.mode === "create"
                ? t("webhooks.create")
                : t("webhooks.save")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
