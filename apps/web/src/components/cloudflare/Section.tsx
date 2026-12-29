// SPDX-License-Identifier: AGPL-3.0-only
import type * as React from "react"

/** BoardUI settings pattern: the heading sits above a filled card. */
export function Section({
  title,
  hint,
  children,
}: {
  title: string
  hint?: string
  children: React.ReactNode
}) {
  return (
    <section className="space-y-3">
      <div className="space-y-1 px-1">
        <h2 className="text-sm leading-5 font-medium">{title}</h2>
        {hint && (
          <p className="text-[13px] leading-5 text-pretty text-muted-foreground">
            {hint}
          </p>
        )}
      </div>
      <div className="rounded-2xl bg-panel p-4">{children}</div>
    </section>
  )
}

/** One line of a card: what it is on the left, value or action on the right. */
export function Row({
  label,
  hint,
  children,
}: {
  label: React.ReactNode
  hint?: string
  children?: React.ReactNode
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 text-sm leading-5">
      <div className="min-w-0 flex-1 basis-40">
        <p className="font-medium">{label}</p>
        {hint && (
          <p className="text-[13px] leading-5 text-muted-foreground">{hint}</p>
        )}
      </div>
      {children && (
        <div className="flex max-w-full min-w-0 flex-wrap items-center gap-2">
          {children}
        </div>
      )}
    </div>
  )
}
