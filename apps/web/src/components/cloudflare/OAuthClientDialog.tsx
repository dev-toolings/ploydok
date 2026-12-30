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
  onPrepared,
}: {
  repair: boolean
  onPrepared: () => void
}) {
  const { t } = useTranslation("cloudflare")
  const client = useCloudflareOAuthClient(true)
  const remove = useRemoveCloudflareOAuthClient()
  const [editing, setEditing] = React.useState(repair)
  const [confirm, setConfirm] = React.useState(false)
  const configured = client.data?.configured === true
  const form = !!client.data && (!configured || editing)
  return (
    <>
      <DialogHeader className="pr-8">
        <DialogTitle>
          {t(
            !form
              ? "client.instanceTitle"
              : repair && configured
                ? "client.repair"
                : "client.title"
          )}
        </DialogTitle>
        <DialogDescription>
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
        <div className="min-w-0 rounded-2xl bg-panel p-4">
          {form ? (
            <OAuthClientForm
              client={client.data}
              credentialsOnly={repair && configured}
              onSaved={() =>
                configured && !repair ? setEditing(false) : onPrepared()
              }
              {...(configured ? { onCancel: () => setEditing(false) } : {})}
            />
          ) : (
            <>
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
                  onClick={() => setEditing(true)}
                >
                  {t("client.replace")}
                </Button>
              </div>
            </>
          )}
        </div>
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
          title={t("client.removeTitle")}
          description={t("client.removeHint")}
          confirm={t("client.remove")}
          destructive
          pending={remove.isPending}
          error={remove.error}
          onClose={() => setConfirm(false)}
          onConfirm={() =>
            remove.mutate(undefined, { onSuccess: () => setConfirm(false) })
          }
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
  repair = false,
  onPrepared,
}: {
  children: React.ReactNode
  /** Cloudflare refuses the saved credentials: opens on their fields. */
  repair?: boolean
  /** Runs once the first registration is saved, to lead to the next step. */
  onPrepared?: () => void
}) {
  const [open, setOpen] = React.useState(false)
  const content = React.useRef<HTMLDivElement>(null)
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>{children}</DialogTrigger>
      <DialogContent
        ref={content}
        className="max-h-[90dvh] overflow-y-auto overscroll-contain sm:max-w-2xl"
        onInteractOutside={(event) => {
          // The steps alternate with Cloudflare's own page: a stray click must
          // not lose them.
          if (content.current?.querySelector("form")) event.preventDefault()
        }}
      >
        <Body
          repair={repair}
          onPrepared={() => {
            setOpen(false)
            onPrepared?.()
          }}
        />
      </DialogContent>
    </Dialog>
  )
}
