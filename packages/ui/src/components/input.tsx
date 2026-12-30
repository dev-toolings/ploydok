// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { cn } from "@workspace/ui/lib/utils"

type InputProps = React.ComponentProps<"input"> & {
  /**
   * Text input that only accepts digits, or digits and one decimal point.
   * Use it instead of `type="number"`: no arrows, no change on scroll, no "e".
   * `min`, `max` and `step` are still checked when the form is submitted.
   */
  numeric?: boolean | "decimal"
}

function Input({ numeric, ...props }: InputProps) {
  return numeric ? (
    <NumericInput decimal={numeric === "decimal"} {...props} />
  ) : (
    <TextInput {...props} />
  )
}

function digitsOnly(text: string): string {
  return text.replace(/\D/g, "")
}

function decimalOnly(text: string): string {
  const [whole, ...rest] = text
    .replace(/,/g, ".")
    .replace(/[^\d.]/g, "")
    .split(".")
  return rest.length > 0 ? `${whole}.${rest.join("")}` : whole
}

function NumericInput({
  decimal,
  min,
  max,
  step = decimal ? "any" : undefined,
  ref,
  onChange,
  ...props
}: Omit<InputProps, "numeric"> & { decimal: boolean }) {
  const inputRef = React.useRef<HTMLInputElement>(null)
  React.useImperativeHandle(ref, () => inputRef.current as HTMLInputElement)

  // A text input ignores min, max and step. A detached number input checks
  // them and gives the message in the browser's language.
  const validate = (input: HTMLInputElement): void => {
    const probe = document.createElement("input")
    probe.type = "number"
    probe.min = String(min ?? "")
    probe.max = String(max ?? "")
    probe.step = String(step ?? "")
    probe.required = input.required || input.value !== ""
    probe.value = input.value.replace(/\.$/, "")
    input.setCustomValidity(probe.validationMessage)
  }
  React.useEffect(() => {
    if (inputRef.current) validate(inputRef.current)
  })

  return (
    <TextInput
      autoComplete="off"
      {...props}
      ref={inputRef}
      type="text"
      inputMode={decimal ? "decimal" : "numeric"}
      onChange={(event) => {
        const input = event.target
        const clean = decimal ? decimalOnly : digitsOnly
        const value = clean(input.value)
        if (value !== input.value) {
          const caret = clean(
            input.value.slice(0, input.selectionStart ?? undefined)
          ).length
          input.value = value
          input.setSelectionRange(caret, caret)
        }
        validate(input)
        onChange?.(event)
      }}
    />
  )
}

function TextInput({
  className,
  type,
  ...props
}: React.ComponentProps<"input">) {
  return (
    <input
      type={type}
      data-slot="input"
      className={cn(
        "h-8 w-full min-w-0 rounded-[10px] border border-input bg-background px-2.5 py-1 text-base text-foreground transition-colors outline-none file:inline-flex file:h-6 file:border-0 file:bg-transparent file:text-sm file:font-medium file:text-foreground placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/20 disabled:pointer-events-none disabled:cursor-not-allowed disabled:bg-input/50 disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 md:text-sm dark:disabled:bg-input/80 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40",
        className
      )}
      {...props}
    />
  )
}

export { Input }
