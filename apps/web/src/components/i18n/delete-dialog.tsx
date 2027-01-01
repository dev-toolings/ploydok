// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { RiCheckLine, RiFileCopyLine } from "@remixicon/react"
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from "@workspace/ui/components/alert-dialog"
import { Button } from "@workspace/ui/components/button"
import { Input } from "@workspace/ui/components/input"
import { useTranslation } from "react-i18next"
import { copyToClipboard, notifyCopyFailed } from "../../lib/clipboard"
import { usePendingAction } from "../../lib/hooks/use-pending-action"

/** Each kind has its title and its consequences in `common:deleteDialog`. */
export type DeleteKind =
  | "address"
  | "app"
  | "backup"
  | "channel"
  | "cron"
  | "database"
  | "destination"
  | "dnsRecord"
  | "environment"
  | "passkey"
  | "project"
  | "registry"
  | "resources"
  | "route"
  | "secret"
  | "service"
  | "sso"
  | "tunnel"
  | "variable"
  | "volume"
  | "webhook"
  | "workspace"

interface DeleteDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  kind: DeleteKind
  /** What the user types to confirm. */
  name: string
  /** Replaces the default title of the kind. */
  title?: string
  /** Replaces the default consequences of the kind. */
  description?: React.ReactNode
  /** Label of the red button. */
  action?: string
  /** Warnings, inventory or options, between the text and the confirmation. */
  children?: React.ReactNode
  /** The deletion cannot start: hides the confirmation. */
  blocked?: boolean
  /** Close immediately without the minimum pending floor. */
  immediate?: boolean
  /**
   * The dialog waits for it, then closes. A rejection is shown in the dialog,
   * and `false` keeps it open for another try.
   */
  onConfirm: () => unknown
  /** Null when the caller shows the error itself. */
  errorMessage?: (error: unknown) => string | null
  /** Where the focus goes back. By default, the element that had it. */
  returnFocus?: React.RefObject<HTMLElement | null>
}

/** The one dialog that deletes something: the user types its name first. */
export function DeleteDialog(props: DeleteDialogProps): React.JSX.Element {
  const { open, onOpenChange, onConfirm, returnFocus, immediate } = props
  // Callers clear their target on close: keep the texts while it animates out.
  const shown = React.useRef(props)
  if (open) shown.current = props
  const input = React.useRef<HTMLInputElement>(null)
  const removal = usePendingAction(
    async () => {
      if ((await onConfirm()) === false) return false
      onOpenChange(false)
      return true
    },
    immediate ? { minVisibleMs: 0 } : undefined
  )
  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!removal.pending) onOpenChange(next)
      }}
    >
      <AlertDialogContent
        className="max-w-lg gap-0 rounded-2xl bg-panel p-1.5 sm:max-w-lg"
        onOpenAutoFocus={(event) => {
          if (!input.current) return
          event.preventDefault()
          input.current.focus({ preventScroll: true })
        }}
        onCloseAutoFocus={(event) => {
          if (!returnFocus) return
          event.preventDefault()
          returnFocus.current?.focus()
        }}
      >
        <DeleteForm
          {...shown.current}
          inputRef={input}
          pending={removal.pending}
          run={removal.run}
        />
      </AlertDialogContent>
    </AlertDialog>
  )
}

/** Mounted with the dialog content, so each opening starts empty. */
function DeleteForm({
  kind,
  name,
  title,
  description,
  action,
  children,
  blocked = false,
  errorMessage,
  inputRef,
  pending,
  run,
}: DeleteDialogProps & {
  inputRef: React.RefObject<HTMLInputElement | null>
  pending: boolean
  run: () => Promise<boolean>
}): React.JSX.Element {
  const { t } = useTranslation("common")
  const [typed, setTyped] = React.useState("")
  const [error, setError] = React.useState<string | null>(null)
  const [copied, setCopied] = React.useState(false)
  // The name is an element of its own inside these two sentences.
  const [permanent, typeName] = ["permanent", "typeName"].map((key) =>
    t(`deleteDialog.${key}`, { name: "\n" }).split("\n")
  )
  const confirmed = !blocked && name !== "" && typed.trim() === name.trim()

  const submit = async (): Promise<void> => {
    if (!confirmed || pending) return
    setError(null)
    try {
      if (!(await run())) setTyped("")
    } catch (failure) {
      setError(
        errorMessage
          ? errorMessage(failure)
          : failure instanceof Error
            ? failure.message
            : t("deleteDialog.failed")
      )
    }
  }

  const copy = async (): Promise<void> => {
    try {
      await copyToClipboard(name)
      setCopied(true)
      inputRef.current?.focus()
    } catch {
      notifyCopyFailed()
    }
  }

  return (
    <form
      className="min-w-0"
      autoComplete="off"
      onSubmit={(event) => {
        event.preventDefault()
        void submit()
      }}
    >
      <div className="flex min-w-0 flex-col gap-4 rounded-xl border border-border bg-panel-inset p-4 sm:p-5">
        <div className="flex min-w-0 flex-col gap-2">
          <AlertDialogTitle className="[overflow-wrap:anywhere]">
            {title ?? t(`deleteDialog.title.${kind}`)}
          </AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="flex min-w-0 flex-col gap-2 text-sm [overflow-wrap:anywhere] text-muted-foreground">
              {title ? null : (
                <p>
                  {permanent[0]}
                  <strong className="font-semibold">{name}</strong>
                  {permanent[1]}
                </p>
              )}
              <p>{description ?? t(`deleteDialog.hint.${kind}`)}</p>
            </div>
          </AlertDialogDescription>
        </div>

        {children}

        {blocked ? null : (
          <div className="flex min-w-0 flex-col gap-2">
            <p className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm font-medium text-foreground">
              <span>{typeName[0]}</span>
              <button
                type="button"
                disabled={pending}
                onClick={() => void copy()}
                title={t("copy")}
                aria-label={t("deleteDialog.copyName", { name })}
                className="inline-flex max-w-full min-w-0 cursor-pointer items-center gap-2 rounded-md border border-border bg-panel px-2 py-1 text-left font-mono text-[13px] leading-4 font-medium transition-colors outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none"
              >
                <span className="min-w-0 break-all">{name}</span>
                {copied ? (
                  <RiCheckLine
                    aria-hidden="true"
                    className="size-3.5 shrink-0 text-emerald-600"
                  />
                ) : (
                  <RiFileCopyLine
                    aria-hidden="true"
                    className="size-3.5 shrink-0 text-muted-foreground"
                  />
                )}
              </button>
              <span>{typeName[1]}</span>
            </p>
            <span role="status" className="sr-only">
              {copied ? t("copied") : ""}
            </span>
            <Input
              ref={inputRef}
              aria-label={t("deleteDialog.typeName", { name })}
              value={typed}
              onChange={(event) => setTyped(event.target.value)}
              placeholder={name}
              disabled={pending}
              className="h-10"
              autoComplete="off"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
            />
          </div>
        )}

        {error ? (
          <p role="alert" className="text-sm break-words text-destructive">
            {error}
          </p>
        ) : null}
      </div>

      <div className="flex items-center justify-between gap-3 px-1.5 pt-1.5">
        <AlertDialogCancel
          type="button"
          variant="ghost"
          className="text-foreground"
          disabled={pending}
        >
          {t("cancel")}
        </AlertDialogCancel>
        <Button
          type="submit"
          loading={pending}
          disabled={!confirmed}
          className="bg-destructive bg-none text-white hover:bg-destructive/90 hover:bg-none active:bg-none"
        >
          {pending ? t("deleteDialog.deleting") : (action ?? t("delete"))}
        </Button>
      </div>
    </form>
  )
}
