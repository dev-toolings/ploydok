// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { useTranslation } from "react-i18next"
import { RiRefreshLine } from "@remixicon/react"
import { Button } from "@workspace/ui/components/button"
import { Skeleton } from "@workspace/ui/components/skeleton"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../i18n/dialog"
import { ApiError } from "../../lib/api"
import {
  useService,
  useServiceUpdate,
  useUpdateService,
} from "../../lib/services"

export function UpdateServiceButton({ id }: { id: string }): React.JSX.Element {
  const { t } = useTranslation("services")
  const [open, setOpen] = React.useState(false)
  const { data: service } = useService(id)
  const preview = useServiceUpdate(id)
  const update = useUpdateService(id)
  const plan = preview.data
  const code = update.error instanceof ApiError ? update.error.code : undefined

  return (
    <>
      <Button
        type="button"
        size="sm"
        variant={plan?.available ? "default" : "outline"}
        loading={update.isPending}
        onClick={() => {
          update.reset()
          setOpen(true)
        }}
      >
        <RiRefreshLine className="size-4" />
        {t(plan?.available ? "update.available" : "update.button")}
      </Button>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!update.isPending) setOpen(next)
        }}
      >
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle className="break-words">
              {t("update.title", { name: service?.name ?? "" })}
            </DialogTitle>
            <DialogDescription>{t("update.hint")}</DialogDescription>
          </DialogHeader>
          <div className="grid min-w-0 gap-3 text-sm">
            {preview.isPending ? (
              <Skeleton
                role="status"
                aria-label={t("update.loading")}
                className="h-20 w-full rounded-xl"
              />
            ) : preview.error ? (
              <div
                role="alert"
                className="flex items-center justify-between gap-3 text-destructive"
              >
                <span className="min-w-0 break-words">
                  {t("update.loadFailed", { message: preview.error.message })}
                </span>
                <Button
                  size="sm"
                  variant="outline"
                  loading={preview.isFetching}
                  onClick={() => void preview.refetch()}
                >
                  {t("common:retry")}
                </Button>
              </div>
            ) : plan?.blockedBy ? (
              <p role="alert" className="text-destructive">
                {t(`update.blocked.${plan.blockedBy}`)}
              </p>
            ) : (
              <>
                <p>
                  {plan?.available
                    ? t("update.version", {
                        current: plan.currentVersion ?? "?",
                        next: plan.templateVersion ?? "?",
                      })
                    : t("update.upToDate")}
                </p>
                <ul className="grid scrollbar-thin max-h-56 gap-2 overflow-y-auto rounded-xl border border-border p-3">
                  {plan?.images.map((image) => (
                    <li key={image.service} className="min-w-0">
                      <span className="font-medium">{image.service}</span>
                      <span className="block font-mono text-xs break-all text-muted-foreground">
                        {image.current}
                        {!image.held && image.current !== image.next
                          ? ` → ${image.next}`
                          : ""}
                      </span>
                      {(image.held || image.current === image.next) && (
                        <span className="block text-xs text-muted-foreground">
                          {image.held
                            ? t(`update.held.${image.held}`)
                            : t("update.unchanged")}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
                <p className="text-muted-foreground">{t("update.backup")}</p>
              </>
            )}
            {update.error && (
              <p role="alert" className="break-words text-destructive">
                {code === "UPDATE_ROLLED_BACK"
                  ? t("update.rolledBack")
                  : code === "UPDATE_FAILED"
                    ? t("update.failed")
                    : code === "CONFLICT"
                      ? t("update.busy")
                      : update.error.message}
              </p>
            )}
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={update.isPending}
              onClick={() => setOpen(false)}
            >
              {t("common:cancel")}
            </Button>
            <Button
              type="button"
              loading={update.isPending}
              disabled={!plan || Boolean(plan.blockedBy)}
              onClick={() =>
                update.mutate(undefined, { onSuccess: () => setOpen(false) })
              }
            >
              {t(plan && !plan.available ? "update.refresh" : "update.submit")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
