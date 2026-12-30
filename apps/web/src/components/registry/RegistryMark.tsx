// SPDX-License-Identifier: AGPL-3.0-only
import { RiGithubFill, RiGitlabFill, RiShip2Line } from "@remixicon/react"
import { cn } from "@workspace/ui/lib/utils"
import type { RemixiconComponentType } from "@remixicon/react"
import type { RegistryProviderId } from "../../lib/registry-providers"

const MARKS: Record<
  RegistryProviderId,
  { source: string } | { icon: RemixiconComponentType; className?: string }
> = {
  dockerhub: { source: "docker" },
  ghcr: { icon: RiGithubFill, className: "text-foreground" },
  gitlab: { icon: RiGitlabFill, className: "text-[#fc6d26]" },
  quay: { source: "quay" },
  other: { icon: RiShip2Line },
}

export function RegistryMark({
  provider,
}: {
  provider: RegistryProviderId
}): React.JSX.Element {
  const mark = MARKS[provider]
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-flex size-10 shrink-0 items-center justify-center rounded-lg border border-panel-border/70",
        "source" in mark ? "bg-white" : "bg-panel-inset text-muted-foreground"
      )}
    >
      {"source" in mark ? (
        <img
          src={`/icons/registry/${mark.source}.svg`}
          alt=""
          width={20}
          height={20}
          className="size-5 shrink-0 object-contain"
        />
      ) : (
        <mark.icon className={cn("size-5", mark.className)} />
      )}
    </span>
  )
}
