// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { Button } from "@workspace/ui/components/button"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@workspace/ui/components/alert-dialog"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@workspace/ui/components/dropdown-menu"
import {
  RiDeleteBinLine,
  RiHistoryLine,
  RiMore2Fill,
  RiRefreshLine,
  RiRocketLine,
  RiStopCircleLine,
  RiTerminalBoxLine,
} from "@remixicon/react"
import { cn } from "@workspace/ui/lib/utils"
import { Link, useNavigate } from "@tanstack/react-router"
import { useTranslation } from "react-i18next"
import { useBuilds } from "../../lib/apps"
import {
  useDeployApp,
  useRestartApp,
  useRollbackApp,
  useStopApp,
} from "../../lib/apps-mutations"
import { useMe } from "../../lib/auth"
import { usePendingAction } from "../../lib/hooks/use-pending-action"
import {
  appDeploymentPath,
  organizationPath,
  useCurrentOrganizationSlug,
} from "../../lib/organizations"
import { DeleteAppDialog } from "./DeleteAppDialog"
import type { AppDetail } from "../../lib/apps"
import type { AppStatus } from "@ploydok/shared"

function isBuildInFlight(status: AppStatus): boolean {
  return (
    status === "building" || status === "pending" || status === "restarting"
  )
}

export function shouldUseDeployLabel(status: AppStatus): boolean {
  return status === "stopped" || status === "failed" || status === "created"
}

export function canStopRuntime(status: AppStatus): boolean {
  return status !== "stopped" && status !== "created"
}

function useScrollbarInset(ref: React.RefObject<HTMLElement | null>): void {
  React.useLayoutEffect(() => {
    const bar = ref.current
    if (!bar) return
    let scroller: HTMLElement | null = bar.parentElement
    while (scroller) {
      const overflowY = getComputedStyle(scroller).overflowY
      if (overflowY === "auto" || overflowY === "scroll") break
      scroller = scroller.parentElement
    }
    if (!scroller) return
    const el = scroller
    const sync = () => {
      bar.style.setProperty(
        "--app-actions-scrollbar",
        `${el.offsetWidth - el.clientWidth}px`
      )
    }
    sync()
    const observer = new ResizeObserver(sync)
    observer.observe(el)
    if (el.firstElementChild) observer.observe(el.firstElementChild)
    return () => observer.disconnect()
  }, [ref])
}

type Confirm = "restart" | "stop" | "rollback"

/** Every action on the app, behind one floating button. */
export function AppActionsMenu({ app }: { app: AppDetail }): React.JSX.Element {
  const { t } = useTranslation("apps")
  const { data: builds } = useBuilds(app.id, { initialData: app.builds })
  const { data: me } = useMe()
  const needs2FA = Boolean(me?.needs_second_factor)
  const [confirm, setConfirm] = React.useState<Confirm | null>(null)
  const [deleting, setDeleting] = React.useState(false)

  const anchor = React.useRef<HTMLDivElement>(null)
  const trigger = React.useRef<HTMLButtonElement>(null)
  useScrollbarInset(anchor)

  const deploy = useDeployApp(app.id)
  const navigate = useNavigate()
  const orgSlug = useCurrentOrganizationSlug()
  const deployAndOpen = usePendingAction(async () => {
    const { buildId } = await deploy.mutateAsync()
    if (orgSlug) {
      await navigate({ href: appDeploymentPath(orgSlug, app.id, buildId) })
    }
  })
  const restart = useRestartApp(app.id)
  const rollback = useRollbackApp(app.id)
  const stop = useStopApp(app.id)
  const actions = { restart, rollback, stop }

  const inFlight = isBuildInFlight(app.status)
  const useDeployLabel = shouldUseDeployLabel(app.status)
  // Files served by the proxy: there is no process to restart.
  const isStaticSite = app.buildMethod === "static"
  const canRollback =
    (builds ?? []).filter((b) => b.status === "succeeded").length >= 2
  // The menu closes on click, so its button carries the progress.
  const pending =
    deployAndOpen.pending ||
    restart.isPending ||
    rollback.isPending ||
    stop.isPending
  const shellHref = orgSlug
    ? organizationPath(orgSlug, `apps/${app.id}/shell`)
    : `/apps/${app.id}/shell`

  return (
    <div
      ref={anchor}
      data-slot="app-actions"
      className="fixed right-[calc(var(--app-actions-scrollbar,0px)+1rem)] bottom-[calc(1rem+env(safe-area-inset-bottom))] z-30 md:right-[calc(var(--app-actions-scrollbar,0px)+2rem)] md:bottom-6"
    >
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            ref={trigger}
            size="icon-lg"
            variant="outline"
            loading={pending}
            aria-label={t("actions.runtimeControls")}
            title={t("actions.runtimeControls")}
            className="rounded-full shadow-xl"
          >
            <RiMore2Fill className="size-5" aria-hidden="true" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          side="top"
          align="end"
          sideOffset={8}
          className="w-56 rounded-xl p-1.5 [&_[role=menuitem]]:gap-2.5 [&_[role=menuitem]]:px-2.5 [&_[role=menuitem]]:py-2"
        >
          <DropdownMenuItem
            disabled={inFlight}
            title={t("actions.deployHint")}
            onSelect={() => void deployAndOpen.run().catch(() => undefined)}
          >
            <RiRocketLine aria-hidden="true" />
            {useDeployLabel ? t("actions.deploy") : t("actions.redeploy")}
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={useDeployLabel || inFlight || isStaticSite}
            title={t("actions.restartHint")}
            onSelect={() => setConfirm("restart")}
          >
            <RiRefreshLine aria-hidden="true" />
            <Labelled
              text={t("actions.restart")}
              reason={
                isStaticSite ? t("actions.restartStaticSite") : undefined
              }
            />
          </DropdownMenuItem>
          {canStopRuntime(app.status) && (
            <DropdownMenuItem
              disabled={inFlight}
              title={t("actions.stopHint")}
              onSelect={() => setConfirm("stop")}
            >
              <RiStopCircleLine aria-hidden="true" />
              {t("actions.stop")}
            </DropdownMenuItem>
          )}
          <DropdownMenuItem
            disabled={!canRollback || inFlight}
            title={t("actions.rollbackHint")}
            onSelect={() => setConfirm("rollback")}
          >
            <RiHistoryLine aria-hidden="true" />
            <Labelled
              text={t("actions.rollback")}
              reason={canRollback ? undefined : t("actions.rollbackNeedTwo")}
            />
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem asChild disabled={app.status !== "running"}>
            <Link to={shellHref as never}>
              <RiTerminalBoxLine aria-hidden="true" />
              {t("nav.shell")}
            </Link>
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            variant="destructive"
            disabled={needs2FA}
            onSelect={() => setDeleting(true)}
          >
            <RiDeleteBinLine aria-hidden="true" />
            <Labelled
              text={t("actions.deleteApp")}
              reason={needs2FA ? t("actions.need2fa") : undefined}
            />
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <ConfirmDialog
        action={confirm}
        onClose={() => setConfirm(null)}
        onConfirm={(action) => actions[action].mutate()}
        returnFocus={trigger}
      />
      <DeleteAppDialog
        app={app}
        open={deleting}
        onClose={() => setDeleting(false)}
        returnFocus={trigger}
      />
    </div>
  )
}

/** A disabled item cannot show a tooltip, so it says why in the menu. */
function Labelled({
  text,
  reason,
}: {
  text: string
  reason: string | undefined
}): React.JSX.Element {
  return (
    <span>
      {text}
      {reason && <span className="block text-xs leading-4">{reason}</span>}
    </span>
  )
}

function ConfirmDialog({
  action,
  onClose,
  onConfirm,
  returnFocus,
}: {
  action: Confirm | null
  onClose: () => void
  onConfirm: (action: Confirm) => void
  returnFocus: React.RefObject<HTMLElement | null>
}): React.JSX.Element {
  const { t } = useTranslation(["apps", "common"])
  // Keeps the text in place while the dialog fades out.
  const [shown, setShown] = React.useState<Confirm>("restart")
  if (action && action !== shown) setShown(action)
  const copy = {
    restart: [
      "actions.restartConfirm",
      "actions.restartConfirmHint",
      "actions.restart",
    ],
    stop: [
      "actions.stopConfirmTitle",
      "actions.stopConfirmBody",
      "actions.stopApplication",
    ],
    rollback: [
      "actions.rollbackConfirmTitle",
      "actions.rollbackConfirmHint",
      "actions.rollbackAction",
    ],
  }[shown] as [string, string, string]
  return (
    <AlertDialog
      open={action !== null}
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <AlertDialogContent
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          returnFocus.current?.focus()
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>{t(copy[0])}</AlertDialogTitle>
          <AlertDialogDescription asChild={shown === "stop"}>
            {shown === "stop" ? (
              <div>
                <p className="mb-2">{t(copy[1])}</p>
                <ul className="list-disc space-y-1 pl-5 text-left text-xs">
                  <li>{t("actions.stopConfirm")}</li>
                  <li>{t("actions.stopLost")}</li>
                  <li>{t("actions.stopPreserved")}</li>
                </ul>
              </div>
            ) : (
              t(copy[1])
            )}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t("common:cancel")}</AlertDialogCancel>
          <AlertDialogAction
            onClick={() => onConfirm(shown)}
            className={cn(
              shown === "stop" &&
                "bg-destructive bg-none text-white hover:bg-destructive/90"
            )}
          >
            {t(copy[2])}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
