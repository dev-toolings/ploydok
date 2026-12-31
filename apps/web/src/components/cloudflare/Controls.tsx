// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { useTranslation } from "react-i18next"
import { Label } from "@workspace/ui/components/label"
import { Input } from "@workspace/ui/components/input"
import { Button } from "@workspace/ui/components/button"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@workspace/ui/components/select"
import { cloudflareMessage } from "../../lib/cloudflare"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../i18n/dialog"

export function TextField({
  label,
  hint,
  error,
  ...props
}: React.ComponentProps<typeof Input> & {
  label: string
  hint?: string
  error?: string
}) {
  const id = React.useId()
  return (
    <div className="min-w-0 space-y-2">
      <Label htmlFor={id}>{label}</Label>
      <Input
        {...props}
        id={id}
        aria-invalid={error ? true : props["aria-invalid"]}
        aria-describedby={
          error
            ? id + "-error"
            : hint
              ? id + "-hint"
              : props["aria-describedby"]
        }
      />
      {error ? (
        <p
          id={id + "-error"}
          role="alert"
          className="text-xs leading-5 text-destructive"
        >
          {error}
        </p>
      ) : (
        hint && (
          <p
            id={id + "-hint"}
            className="text-xs leading-5 text-muted-foreground"
          >
            {hint}
          </p>
        )
      )}
    </div>
  )
}

export function Choice({
  label,
  value,
  onChange,
  options,
  placeholder,
  disabled,
}: {
  label: string
  value: string
  onChange: (value: string) => void
  options: Array<{ value: string; label: string; disabled?: boolean }>
  placeholder?: string
  disabled?: boolean
}) {
  const id = React.useId()
  return (
    <div className="min-w-0 space-y-2">
      <Label htmlFor={id}>{label}</Label>
      <Select
        value={value}
        onValueChange={onChange}
        disabled={disabled || !options.length}
      >
        <SelectTrigger id={id} className="w-full min-w-0">
          <SelectValue placeholder={placeholder} />
        </SelectTrigger>
        <SelectContent>
          {options.map((o) => (
            <SelectItem key={o.value} value={o.value} disabled={o.disabled}>
              {o.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  )
}

export function Problem({
  error,
  retry,
  busy,
}: {
  error: unknown
  retry?: () => void
  busy?: boolean
}) {
  const { t } = useTranslation("common")
  if (!error) return null
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-destructive/10 p-3 text-sm text-destructive"
    >
      {cloudflareMessage(error)}
      {retry && (
        <Button
          variant="outline"
          type="button"
          size="sm"
          onClick={retry}
          loading={busy}
        >
          {t("retry")}
        </Button>
      )}
    </div>
  )
}

export function Confirmation({
  title,
  description,
  onClose,
  onConfirm,
  pending,
  error,
  children,
  confirm,
  destructive,
  returnFocus,
}: {
  title: string
  description: string
  onClose: () => void
  onConfirm: () => void
  pending: boolean
  error?: unknown
  children?: React.ReactNode
  confirm?: string
  destructive?: boolean
  returnFocus?: React.RefObject<HTMLElement | null>
}) {
  const { t } = useTranslation("common")
  return (
    <Dialog
      open
      onOpenChange={(v) => {
        if (!v && !pending) onClose()
      }}
    >
      <DialogContent
        className="max-h-[90dvh] grid-cols-1 overflow-y-auto overscroll-contain sm:max-w-md max-sm:[&_button]:min-h-11"
        onCloseAutoFocus={(event) => {
          if (!returnFocus?.current?.isConnected) return
          event.preventDefault()
          returnFocus.current.focus()
        }}
      >
        <DialogHeader>
          <DialogTitle className="pr-9 leading-6 [overflow-wrap:anywhere]">
            {title}
          </DialogTitle>
          <DialogDescription className="break-words">
            {description}
          </DialogDescription>
        </DialogHeader>
        {children}
        <Problem error={error} />
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            disabled={pending}
            onClick={onClose}
          >
            {t("cancel")}
          </Button>
          <Button
            type="button"
            variant={destructive ? "destructive" : "default"}
            className="h-auto min-h-8 whitespace-normal"
            loading={pending}
            onClick={onConfirm}
          >
            {confirm ?? t("confirm")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
