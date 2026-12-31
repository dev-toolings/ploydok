// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { useTranslation } from "react-i18next"
import { Button } from "@workspace/ui/components/button"
import { Skeleton } from "@workspace/ui/components/skeleton"
import {
  useCloudflareOAuthClient,
  useRemoveCloudflareOAuthClient,
} from "../../lib/cloudflare"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "../i18n/dialog"
import { Confirmation, Problem } from "./Controls"
import { OAuthClientForm } from "./OAuthClientForm"
import { Row } from "./Section"

function Body({
  repair,
  close,
  onPrepared,
}: {
  close: () => void
  repair: boolean
  onPrepared: () => void
}) {
  const { t } = useTranslation("cloudflare")
  const client = useCloudflareOAuthClient(true)
  const remove = useRemoveCloudflareOAuthClient()
  const [editing, setEditing] = React.useState(repair)
  const [confirm, setConfirm] = React.useState(false)
  const removeTrigger = React.useRef<HTMLButtonElement>(null)
  const title = React.useRef<HTMLHeadingElement>(null)
  const edit = (value: boolean) => {
    setEditing(value)
    title.current?.focus()
  }
  const configured = client.data?.configured === true
  const form = !!client.data && (!configured || editing)
  return (
    <>
      <DialogHeader className="pr-10">
        <DialogTitle
          tabIndex={-1}
          ref={title}
          className="leading-6 outline-none"
        >
          {t(
            !form
              ? "client.instanceTitle"
              : configured
                ? "client.repair"
                : "client.title"
          )}
        </DialogTitle>
        <DialogDescription className="[@media(max-height:460px)]:sr-only">
          {t(
            !form
              ? "client.instanceHint"
              : configured
                ? "client.replaceHint"
                : "client.hint"
          )}
        </DialogDescription>
      </DialogHeader>
      {client.data ? (
        <>
          {form ? (
            <OAuthClientForm
              client={client.data}
              credentialsOnly={configured}
              onSaved={() =>
                configured && !repair ? edit(false) : onPrepared()
              }
              onCancel={configured && !repair ? () => edit(false) : close}
            />
          ) : (
            <div className="min-w-0 overflow-y-auto rounded-2xl bg-panel p-4">
              <Row label={t("client.id")}>
                <code className="font-mono text-xs break-all text-muted-foreground">
                  {client.data.clientId}
                </code>
              </Row>
              <div className="mt-4 flex flex-wrap justify-end gap-2 border-t border-border pt-4">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  ref={removeTrigger}
                  onClick={() => {
                    remove.reset()
                    setConfirm(true)
                  }}
                >
                  {t("client.remove")}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => edit(true)}
                >
                  {t("client.replace")}
                </Button>
              </div>
            </div>
          )}
        </>
      ) : client.error ? (
        <Problem
          error={client.error}
          retry={() => void client.refetch()}
          busy={client.isFetching}
        />
      ) : (
        <Skeleton aria-busy="true" className="h-28 rounded-2xl" />
      )}
      {confirm && (
        <Confirmation
          returnFocus={removeTrigger}
          title={t("client.removeTitle")}
          description={t("client.removeHint")}
          confirm={t("client.remove")}
          destructive
          pending={remove.isPending}
          error={remove.error}
          onClose={() => setConfirm(false)}
          onConfirm={() => remove.mutate(undefined, { onSuccess: close })}
        />
      )}
    </>
  )
}

/**
 * The OAuth application shared by the instance, over the current page.
 * Show it to instance administrators only. `children` is the button.
 */
export function OAuthClientDialog({
  children,
  open: controlled,
  onOpenChange,
  returnFocus,
  repair = false,
  onPrepared,
}: {
  children?: React.ReactNode
  open?: boolean
  onOpenChange?: (open: boolean) => void
  returnFocus?: React.RefObject<HTMLElement | null>
  /** Cloudflare refuses the saved credentials: opens on their fields. */
  repair?: boolean
  /** Runs once the first registration is saved, to lead to the next step. */
  onPrepared?: () => void
}) {
  const [localOpen, setLocalOpen] = React.useState(false)
  const setOpen = (value: boolean) => {
    if (controlled === undefined) setLocalOpen(value)
    onOpenChange?.(value)
  }
  const content = React.useRef<HTMLDivElement>(null)
  return (
    <Dialog open={controlled ?? localOpen} onOpenChange={setOpen}>
      {children && <DialogTrigger asChild>{children}</DialogTrigger>}
      <DialogContent
        ref={content}
        className="max-h-[94dvh] grid-cols-1 grid-rows-[auto_minmax(0,1fr)] sm:max-w-xl max-sm:[&>[data-slot=dialog-close]]:size-11"
        onCloseAutoFocus={(event) => {
          if (!returnFocus?.current?.isConnected) return
          event.preventDefault()
          returnFocus.current.focus()
        }}
        onInteractOutside={(event) => {
          // The steps alternate with Cloudflare's own page: a stray click must
          // not lose them.
          if (content.current?.querySelector("form")) event.preventDefault()
        }}
      >
        <Body
          repair={repair}
          close={() => setOpen(false)}
          onPrepared={() => {
            setOpen(false)
            onPrepared?.()
          }}
        />
      </DialogContent>
    </Dialog>
  )
}
