// SPDX-License-Identifier: AGPL-3.0-only
import { useTranslation } from "react-i18next"
import { RiAlertLine } from "@remixicon/react"
import { Skeleton } from "@workspace/ui/components/skeleton"
import { Button } from "@workspace/ui/components/button"
import type { OrganizationDeletionPreview } from "@ploydok/shared"

interface Props {
  preview?: OrganizationDeletionPreview
  loading: boolean
  error?:
    | "failed"
    | "changed"
    | "ownerOnly"
    | "cleanupFailed"
    | "secondFactor"
    | "busy"
  onRetry: () => void
}

export function WorkspaceDeletionInventory({
  preview,
  loading,
  error,
  onRetry,
}: Props) {
  const { t } = useTranslation("settings")
  if (loading) {
    return (
      <div role="status" aria-busy="true" className="space-y-2">
        <p className="text-sm text-muted-foreground">
          {t("workspace.deletion.loading")}
        </p>
        <Skeleton className="h-20 rounded-lg" />
      </div>
    )
  }
  if (error || !preview) {
    return (
      <div
        role="alert"
        className="space-y-3 rounded-lg bg-destructive/5 p-3 text-sm"
      >
        <p>{t(`workspace.deletion.${error ?? "failed"}`)}</p>
        {error !== "ownerOnly" && error !== "secondFactor" && (
          <Button type="button" size="sm" variant="outline" onClick={onRetry}>
            {t("workspace.deletion.retry")}
          </Button>
        )}
      </div>
    )
  }

  return (
    <div className="min-w-0 space-y-3 text-sm">
      {preview.busy && (
        <div
          role="alert"
          className="flex flex-wrap items-start gap-2 rounded-lg bg-muted p-3"
        >
          <RiAlertLine className="mt-0.5 size-4 shrink-0" />
          <p className="min-w-0 flex-1">{t("workspace.deletion.busy")}</p>
          <Button type="button" size="sm" variant="outline" onClick={onRetry}>
            {t("workspace.deletion.retry")}
          </Button>
        </div>
      )}
      {preview.groups.length > 0 ? (
        <section
          aria-label={t("workspace.deletion.resourceList")}
          className="overflow-hidden rounded-xl border border-border"
        >
          <h3 className="border-b bg-muted/50 px-3 py-2 text-sm font-medium">
            {t("workspace.deletion.resourceList")}
          </h3>
          <ul
            tabIndex={0}
            className="max-h-[min(34dvh,20rem)] divide-y divide-border overflow-y-auto overscroll-contain focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          >
            {preview.groups.map(({ kind, count, names }) => (
              <li key={kind} className="min-w-0 px-3 py-2">
                <div className="flex items-center justify-between gap-3">
                  <span className="min-w-0 font-medium [overflow-wrap:anywhere]">
                    {t(`workspace.deletion.groups.${kind}`)}
                  </span>
                  <span className="shrink-0 rounded-md bg-muted px-2 py-0.5 text-xs font-medium tabular-nums">
                    {count}
                  </span>
                </div>
                {names.length > 0 && (
                  <ul className="mt-1 space-y-0.5 text-sm text-muted-foreground">
                    {names.map((name, index) => (
                      <li key={index} className="[overflow-wrap:anywhere]">
                        <bdi>{name}</bdi>
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ul>
        </section>
      ) : (
        <p className="rounded-lg bg-muted p-3">
          {t("workspace.deletion.nothing")}
        </p>
      )}
      <p className="text-xs leading-relaxed text-muted-foreground">
        {preview.groups.some(({ kind }) => kind === "apps") && (
          <>{t("workspace.deletion.appFiles")} </>
        )}
        {t("workspace.deletion.kept")}
      </p>
    </div>
  )
}
