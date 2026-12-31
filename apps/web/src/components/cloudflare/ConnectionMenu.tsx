// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { useTranslation } from "react-i18next"
import {
  RiArrowDownSLine,
  RiKey2Line,
  RiLinksLine,
  RiQuestionLine,
  RiSettings3Line,
} from "@remixicon/react"
import { Button } from "@workspace/ui/components/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@workspace/ui/components/dropdown-menu"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "../i18n/dialog"
import { OAuthClientDialog } from "./OAuthClientDialog"

export function CloudflareHelp() {
  const { t } = useTranslation("cloudflare")
  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          className="max-sm:size-11 pointer-coarse:min-h-11"
          title={t("help.open")}
        >
          <RiQuestionLine aria-hidden="true" />
          <span className="max-sm:sr-only">{t("help.open")}</span>
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[90dvh] grid-cols-1 grid-rows-[auto_minmax(0,1fr)]">
        <DialogHeader className="pr-10">
          <DialogTitle>{t("help.title")}</DialogTitle>
          <DialogDescription>{t("help.intro")}</DialogDescription>
        </DialogHeader>
        <div className="space-y-2 overflow-y-auto overscroll-contain rounded-2xl bg-panel p-3">
          {(["setup", "repair", "domains", "tunnels", "tokens"] as const).map(
            (topic) => (
              <details
                key={topic}
                className="group rounded-xl bg-panel-inset text-sm"
              >
                <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 rounded-xl px-3 py-2 font-medium focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
                  {t(`help.${topic}.title`)}
                  <RiArrowDownSLine
                    aria-hidden="true"
                    className="size-4 shrink-0 group-open:rotate-180"
                  />
                </summary>
                <p className="px-3 pb-3 leading-6 text-muted-foreground">
                  {t(`help.${topic}.body`)}
                </p>
              </details>
            )
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}

/** Workspace owners and instance admins manage different credentials. */
export function ConnectionMenu({
  canManage,
  trigger,
  connect,
}: {
  canManage: boolean
  trigger: React.RefObject<HTMLButtonElement | null>
  connect: () => void
}) {
  const { t } = useTranslation("cloudflare")
  const [adminOpen, setAdminOpen] = React.useState(false)
  const openingDialog = React.useRef(false)
  const button = (
    <Button
      type="button"
      variant="outline"
      ref={trigger}
      title={t(canManage ? "workspace.settings" : "workspace.connection")}
      className="max-sm:min-w-11 pointer-coarse:min-h-11"
      onClick={canManage ? undefined : connect}
    >
      <RiSettings3Line aria-hidden="true" />
      <span className="max-sm:sr-only">
        {t(canManage ? "workspace.settings" : "workspace.connection")}
      </span>
      {canManage && <RiArrowDownSLine aria-hidden="true" />}
    </Button>
  )
  if (!canManage) return button
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>{button}</DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          className="w-64 max-w-[calc(100vw-2rem)]"
          onCloseAutoFocus={(event) => {
            if (openingDialog.current) event.preventDefault()
            openingDialog.current = false
          }}
        >
          <DropdownMenuItem
            onSelect={() => {
              openingDialog.current = true
              connect()
            }}
          >
            <RiLinksLine aria-hidden="true" />
            {t("workspace.connection")}
          </DropdownMenuItem>
          <DropdownMenuItem
            onSelect={() => {
              openingDialog.current = true
              setAdminOpen(true)
            }}
          >
            <RiKey2Line aria-hidden="true" />
            {t("client.instanceTitle")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <OAuthClientDialog
        open={adminOpen}
        onOpenChange={setAdminOpen}
        returnFocus={trigger}
      />
    </>
  )
}
