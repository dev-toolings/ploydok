// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { RiErrorWarningLine } from "@remixicon/react"

function SignalTrace({ reverse = false }: { reverse?: boolean }) {
  return (
    <svg
      viewBox="0 0 96 64"
      aria-hidden="true"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      className={reverse ? "min-w-0 flex-1 rotate-180" : "min-w-0 flex-1"}
    >
      <g className="text-panel-border">
        <path d="M5 32h79M24 9h12q4 0 7 3l17 17q3 3 7 3" />
        <path d="M15 55h21q4 0 7-3l17-17q3-3 7-3" strokeDasharray="3 5" />
        <circle cx="21" cy="9" r="3" />
        <circle cx="12" cy="55" r="3" />
      </g>
      <path d="M61 32h23" />
      <circle cx="84" cy="32" r="11" fill="currentColor" opacity=".1" />
      <circle
        cx="84"
        cy="32"
        r="4"
        className="fill-background"
        strokeWidth="2"
      />
    </svg>
  )
}

export function ErrorSurface({
  status,
  title,
  description,
  actions,
  details,
}: {
  status?: number
  title: string
  description: string
  actions: React.ReactNode
  details?: React.ReactNode
}): React.JSX.Element {
  const titleId = React.useId()
  return (
    <div className="@container mx-auto w-full max-w-lg min-w-0 font-sans text-foreground">
      <div role="alert" aria-labelledby={titleId} className="text-center">
        <div className="mx-auto mb-6 flex w-full max-w-sm items-center justify-center gap-3 text-primary @sm:gap-5">
          <SignalTrace />
          {status === undefined ? (
            <RiErrorWarningLine
              className="size-14 shrink-0"
              aria-hidden="true"
            />
          ) : (
            <span className="text-6xl leading-none font-semibold tracking-tighter text-foreground tabular-nums @sm:text-8xl">
              {status}
            </span>
          )}
          <SignalTrace reverse />
        </div>
        <h1
          id={titleId}
          className="text-2xl font-semibold tracking-tight text-balance wrap-anywhere @sm:text-3xl"
        >
          {title}
        </h1>
        <p className="mx-auto mt-3 max-w-md text-sm leading-6 text-balance wrap-anywhere whitespace-pre-line text-muted-foreground @sm:text-base">
          {description}
        </p>
      </div>
      <div className="mt-7 flex flex-col items-stretch justify-center gap-3 @sm:flex-row @sm:flex-wrap [&>[data-slot=button]]:h-auto [&>[data-slot=button]]:min-h-11 [&>[data-slot=button]]:max-w-full [&>[data-slot=button]]:py-2 [&>[data-slot=button]]:whitespace-normal">
        {actions}
      </div>
      {details && (
        <div className="mt-6 min-w-0 border-t border-border pt-4 text-left text-sm wrap-anywhere">
          {details}
        </div>
      )}
    </div>
  )
}
