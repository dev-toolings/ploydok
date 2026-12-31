// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { toast } from "sonner"
import {
  RiAddLine,
  RiBellLine,
  RiDeleteBinLine,
  RiEditLine,
  RiFlashlightLine,
} from "@remixicon/react"
import { Button } from "@workspace/ui/components/button"
import { Badge } from "@workspace/ui/components/badge"
import { Switch } from "@workspace/ui/components/switch"
import { Skeleton } from "@workspace/ui/components/skeleton"
import { useTranslation } from "react-i18next"
import {
  EVENT_LABELS,
  FUNCTIONAL_KINDS,
  KIND_LABELS,
  useChannels,
  useDeleteChannel,
  useTestChannel,
  useToggleChannel,
} from "../../lib/notification-channels"
import { DeleteDialog } from "../i18n/delete-dialog"
import { ChannelDialog } from "./ChannelDialog"
import type { NotificationChannel } from "../../lib/notification-channels"

interface ChannelListProps {
  appId?: string
  showHeader?: boolean
}

function KindBadge({ kind }: { kind: NotificationChannel["kind"] }) {
  const { t } = useTranslation("settings")
  if (FUNCTIONAL_KINDS.has(kind)) {
    return (
      <Badge
        variant="outline"
        className="border-green-600/40 text-green-700 dark:text-green-400"
      >
        {KIND_LABELS[kind]}
      </Badge>
    )
  }
  return (
    <Badge variant="secondary">
      {KIND_LABELS[kind]} · {t("notifications.comingSoon")}
    </Badge>
  )
}

interface ChannelRowProps {
  channel: NotificationChannel
  appId?: string
  onEdit: (channel: NotificationChannel) => void
}

function ChannelRow({ channel, appId, onEdit }: ChannelRowProps) {
  const { t } = useTranslation("settings")
  const deleteChannel = useDeleteChannel(appId)
  const testChannel = useTestChannel()
  const toggleChannel = useToggleChannel(appId)

  const [deleting, setDeleting] = React.useState(false)

  async function handleTest() {
    try {
      const result = await testChannel.mutateAsync(channel.id)
      if (result.success) {
        toast.success(t("notifications.testSent"))
      } else {
        toast.error(result.message ?? t("notifications.testFailed"))
      }
    } catch (err) {
      const message =
        err instanceof Error ? err.message : t("notifications.testFailed")
      toast.error(message)
    }
  }

  async function handleToggle(enabled: boolean) {
    try {
      await toggleChannel.mutateAsync({ id: channel.id, enabled })
    } catch {
      toast.error(t("notifications.updateFailed"))
    }
  }

  return (
    <div className="flex flex-col gap-3 rounded-lg bg-panel-inset p-4 shadow-[0_1px_1px_0_#0000000d] sm:flex-row sm:items-center sm:justify-between dark:shadow-[0_1px_1px_0_#00000024]">
      <div className="flex min-w-0 flex-col gap-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="truncate text-sm font-medium">{channel.name}</span>
          <KindBadge kind={channel.kind} />
        </div>
        <p className="text-xs text-muted-foreground">
          {channel.events.length === 0
            ? t("notifications.noEvents")
            : channel.events.map((e) => EVENT_LABELS[e]).join(", ")}
        </p>
      </div>

      <div className="flex flex-shrink-0 items-center gap-2">
        {channel.enabled && FUNCTIONAL_KINDS.has(channel.kind) && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => void handleTest()}
            loading={testChannel.isPending}
            title={t("notifications.sendTest")}
          >
            <RiFlashlightLine className="size-4" />
            <span className="sr-only sm:not-sr-only">
              {t("notifications.test")}
            </span>
          </Button>
        )}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => onEdit(channel)}
          title={t("notifications.edit")}
        >
          <RiEditLine className="size-4" />
          <span className="sr-only">
            {t("notifications.editNamed", { name: channel.name })}
          </span>
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => setDeleting(true)}
          className="text-destructive hover:text-destructive"
          title={t("notifications.delete")}
        >
          <RiDeleteBinLine className="size-4" />
          <span className="sr-only">
            {t("notifications.deleteNamed", { name: channel.name })}
          </span>
        </Button>
        <DeleteDialog
          kind="channel"
          name={channel.name}
          open={deleting}
          onOpenChange={setDeleting}
          errorMessage={() => t("notifications.deleteFailed")}
          onConfirm={async () => {
            await deleteChannel.mutateAsync(channel.id)
            toast.success(t("notifications.channelDeleted"))
          }}
        />
        <Switch
          checked={channel.enabled}
          onCheckedChange={(v) => void handleToggle(v)}
          disabled={toggleChannel.isPending}
          size="sm"
          aria-label={t(
            channel.enabled
              ? "notifications.disableNamed"
              : "notifications.enableNamed",
            { name: channel.name }
          )}
          title={t(
            channel.enabled ? "notifications.disable" : "notifications.enable"
          )}
        />
      </div>
    </div>
  )
}

export function ChannelList({
  appId,
  showHeader = true,
}: ChannelListProps): React.JSX.Element {
  const { t } = useTranslation("settings")
  const { data: channels, isLoading } = useChannels(appId)
  const [dialogOpen, setDialogOpen] = React.useState(false)
  const [editingChannel, setEditingChannel] = React.useState<
    NotificationChannel | undefined
  >(undefined)

  function openCreate() {
    setEditingChannel(undefined)
    setDialogOpen(true)
  }

  function openEdit(channel: NotificationChannel) {
    setEditingChannel(channel)
    setDialogOpen(true)
  }

  const isEmpty = !isLoading && (channels?.length ?? 0) === 0

  return (
    <div className="flex flex-col gap-4">
      {showHeader ? (
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="font-heading text-base font-medium">
              {t("notifications.pageTitle")}
            </h2>
            <p className="text-sm text-muted-foreground">
              {t("notifications.listDescription")}
            </p>
          </div>
          {isEmpty ? null : (
            <Button type="button" size="sm" onClick={openCreate}>
              <RiAddLine className="size-4" />
              {t("notifications.addChannel")}
            </Button>
          )}
        </div>
      ) : isEmpty ? null : (
        <div className="flex justify-end">
          <Button type="button" size="sm" onClick={openCreate}>
            <RiAddLine className="size-4" />
            {t("notifications.addChannel")}
          </Button>
        </div>
      )}

      {isLoading ? (
        <div className="flex flex-col gap-3">
          {[1, 2].map((i) => (
            <Skeleton key={i} className="h-20 w-full rounded-lg" />
          ))}
        </div>
      ) : channels && channels.length > 0 ? (
        <div className="flex flex-col gap-3">
          {channels.map((channel) => (
            <ChannelRow
              key={channel.id}
              channel={channel}
              appId={appId}
              onEdit={openEdit}
            />
          ))}
        </div>
      ) : (
        <div className="flex flex-col items-center justify-center rounded-lg border border-dashed border-panel-border bg-panel-inset px-6 py-10 text-center">
          <RiBellLine
            className="mb-3 size-7 text-muted-foreground/50"
            aria-hidden="true"
          />
          <p className="text-sm font-medium">{t("notifications.empty")}</p>
          <p className="mt-1 mb-4 max-w-xs text-xs text-muted-foreground">
            {t("notifications.emptyHint")}
          </p>
          <Button type="button" size="sm" onClick={openCreate}>
            <RiAddLine className="size-4" />
            {t("notifications.addChannel")}
          </Button>
        </div>
      )}

      <ChannelDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        channel={editingChannel}
        appId={appId}
      />
    </div>
  )
}
