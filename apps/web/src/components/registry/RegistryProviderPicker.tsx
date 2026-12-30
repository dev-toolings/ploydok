// SPDX-License-Identifier: AGPL-3.0-only
import { useTranslation } from "react-i18next"
import { cn } from "@workspace/ui/lib/utils"
import { REGISTRY_PROVIDERS } from "../../lib/registry-providers"
import { RegistryMark } from "./RegistryMark"
import type { RegistryProviderId } from "../../lib/registry-providers"

export function RegistryProviderPicker({
  onChoose,
  className,
}: {
  onChoose: (id: RegistryProviderId) => void
  className?: string
}): React.JSX.Element {
  const { t } = useTranslation("settings")
  return (
    <div className={cn("grid grid-cols-1 gap-2 sm:grid-cols-2", className)}>
      {REGISTRY_PROVIDERS.map(({ id }) => (
        <button
          key={id}
          type="button"
          onClick={() => onChoose(id)}
          className="flex min-h-16 cursor-pointer items-center gap-3 rounded-lg border border-panel-border/70 bg-panel p-3 text-left transition-colors outline-none hover:border-primary/50 hover:bg-panel-inset focus-visible:ring-3 focus-visible:ring-ring/50"
        >
          <RegistryMark provider={id} />
          <span className="min-w-0">
            <span className="block text-sm font-medium text-foreground">
              {t(`registry.providers.${id}.name`)}
            </span>
            <span className="block text-xs text-muted-foreground">
              {t(`registry.providers.${id}.short`)}
            </span>
          </span>
        </button>
      ))}
    </div>
  )
}
