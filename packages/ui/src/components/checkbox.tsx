// SPDX-License-Identifier: AGPL-3.0-only
import { RiCheckLine, RiSubtractLine } from "@remixicon/react"
import { Checkbox as CheckboxPrimitive } from "radix-ui"

import { cn } from "@workspace/ui/lib/utils"
import type * as React from "react"

/** shadcn/ui checkbox (Radix) with the BoardUI look. */
function Checkbox({
  className,
  ...props
}: React.ComponentProps<typeof CheckboxPrimitive.Root>) {
  return (
    <CheckboxPrimitive.Root
      data-slot="checkbox"
      className={cn(
        "group/checkbox peer relative flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-[4px] border border-foreground/30 bg-background text-white shadow-xs transition-colors outline-none after:absolute after:-inset-2 hover:border-foreground/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive data-[state=checked]:border-[#155dfc] data-[state=checked]:bg-[image:var(--gradient-primary)] data-[state=checked]:shadow-[inset_0_1px_0_0_#ffffff40] data-[state=checked]:hover:bg-[image:var(--gradient-primary-hover)] data-[state=indeterminate]:border-[#155dfc] data-[state=indeterminate]:bg-[image:var(--gradient-primary)] data-[state=indeterminate]:shadow-[inset_0_1px_0_0_#ffffff40]",
        className
      )}
      {...props}
    >
      <CheckboxPrimitive.Indicator
        data-slot="checkbox-indicator"
        className="flex items-center justify-center"
      >
        <RiCheckLine className="size-3.5 group-data-[state=indeterminate]/checkbox:hidden" />
        <RiSubtractLine className="hidden size-3.5 group-data-[state=indeterminate]/checkbox:block" />
      </CheckboxPrimitive.Indicator>
    </CheckboxPrimitive.Root>
  )
}

export { Checkbox }
