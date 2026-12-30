// SPDX-License-Identifier: AGPL-3.0-only
import { cn } from "@workspace/ui/lib/utils"
import type * as React from "react"

/**
 * BoardUI surface of a table: white rows under a gray header, inside a thin
 * border. A bare bordered table lets the gray of its card show through.
 */
function TableFrame({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="table-frame"
      className={cn(
        "scrollbar-thin overflow-x-auto rounded-xl border border-[#ebebeb] bg-panel-inset dark:border-neutral-800 [&_thead]:border-b [&_thead]:border-[#ebebeb] [&_thead]:bg-panel dark:[&_thead]:border-neutral-800",
        className
      )}
      {...props}
    />
  )
}

export { TableFrame }
