// SPDX-License-Identifier: AGPL-3.0-only
// Row geometry and curved guides adapted from BoardUI's free Tree View
// (MIT, Copyright (c) 2026 Mertcan Dundar Esmergul), without its React Aria
// and Motion dependencies: rows here hold their own links and buttons.
import * as React from "react"
import {
  RiArrowRightSLine,
  RiFolder3Line,
  RiFolderOpenLine,
} from "@remixicon/react"
import { cn } from "@workspace/ui/lib/utils"

export function TreeView({ className, ...props }: React.ComponentProps<"ul">) {
  return (
    <ul
      className={cn(
        "flex min-w-0 flex-col gap-0.5 rounded-2xl border border-border bg-panel-inset p-2",
        className
      )}
      {...props}
    />
  )
}

/** A folder row. `children` are the TreeViewItem rows nested under it. */
export function TreeViewBranch({
  open,
  onOpenChange,
  toggleLabel,
  leading,
  label,
  actions,
  children,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  toggleLabel: string
  /** Control before the folder icon, such as a select-all checkbox. */
  leading?: React.ReactNode
  label: React.ReactNode
  actions?: React.ReactNode
  children?: React.ReactNode
}) {
  const id = React.useId()
  const Folder = open ? RiFolderOpenLine : RiFolder3Line
  return (
    <li className="min-w-0">
      <div className="relative flex min-h-9 min-w-0 items-center gap-1 rounded-xl px-2 transition-colors hover:bg-accent/40 [&_a]:relative [&_a]:z-10">
        {open && (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute top-[calc(50%+8px)] bottom-0 left-[18px] w-px bg-foreground/20"
          />
        )}
        {/* The ::after stretches the toggle over the whole row; links and
            actions sit above it and keep their own click. */}
        <button
          type="button"
          className="flex size-5 shrink-0 cursor-pointer items-center justify-center outline-none after:absolute after:inset-0 after:rounded-xl focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset"
          aria-label={toggleLabel}
          aria-expanded={open}
          aria-controls={id}
          onClick={() => onOpenChange(!open)}
        >
          <RiArrowRightSLine
            className={cn(
              "size-4 opacity-50 transition-transform duration-150 motion-reduce:transition-none",
              open && "rotate-90"
            )}
          />
        </button>
        {leading && <div className="relative z-10 mx-1 flex">{leading}</div>}
        <Folder
          aria-hidden="true"
          className="mr-1 size-4 shrink-0 text-muted-foreground"
        />
        {label}
        {actions && (
          <div className="relative z-10 flex shrink-0 items-center gap-1">
            {actions}
          </div>
        )}
      </div>
      <div
        id={id}
        inert={!open}
        className={cn(
          "grid transition-[grid-template-rows,opacity,filter,translate] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
          open
            ? "grid-rows-[1fr]"
            : "-translate-y-1 grid-rows-[0fr] opacity-0 blur-xs"
        )}
      >
        <ul className="min-h-0 min-w-0 overflow-hidden">{children}</ul>
      </div>
    </li>
  )
}

/** A nested row, tied to its branch by a curved guide. */
export function TreeViewItem({
  className,
  children,
  ...props
}: React.ComponentProps<"li">) {
  return (
    <li className="group/tree-item relative min-w-0 py-px pl-9" {...props}>
      <span
        aria-hidden="true"
        className="pointer-events-none absolute inset-y-0 left-[18px] w-4 text-foreground/20"
      >
        <span className="absolute top-0 bottom-[calc(50%+6px)] left-0 w-px bg-current" />
        <svg
          width="16"
          height="7"
          viewBox="0 0 16 7"
          fill="none"
          className="absolute top-[calc(50%-6px)] left-0"
        >
          <path d="M0.5 0 Q0.5 6 6.5 6 H15.5" stroke="currentColor" />
        </svg>
        <span className="absolute top-[calc(50%-6px)] bottom-0 left-0 w-px bg-current group-last/tree-item:hidden" />
      </span>
      <div
        className={cn(
          "flex min-w-0 items-center gap-2 rounded-xl px-2 transition-colors hover:bg-accent/40 sm:gap-3",
          className
        )}
      >
        {children}
      </div>
    </li>
  )
}
