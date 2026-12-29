// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { RiEqualizerLine } from "@remixicon/react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import { Button } from "@workspace/ui/components/button"
import { Label } from "@workspace/ui/components/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@workspace/ui/components/select"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "../i18n/dialog"
import { apiFetch } from "../../lib/api/client"

type Capacity = {
  override: number | null
  limit: number | null
  recommended: number
  min: number
  max: number
  active: number
  waiting: number
  host: {
    cpus: number
    totalMiB: number
    availableMiB: number
    load: number
  } | null
}

const path = "/admin/deploy-capacity"
const queryKey = ["deploy-capacity"]

export function DeployCapacityDialog(): React.JSX.Element {
  const { t, i18n } = useTranslation("workspace", {
    keyPrefix: "deployments.capacity",
  })
  const { t: common } = useTranslation("common")
  const [open, setOpen] = React.useState(false)
  const [draft, setDraft] = React.useState<number | null>()
  const controlId = React.useId()
  const client = useQueryClient()
  const save = useMutation({
    mutationFn: (override: number | null) =>
      apiFetch<Capacity>(path, { method: "POST", body: { override } }),
    onMutate: () => client.cancelQueries({ queryKey }),
    onSuccess: (result) => {
      client.setQueryData(queryKey, result)
      setDraft(undefined)
      toast.success(t("saved"))
    },
    onError: () => client.invalidateQueries({ queryKey }),
  })
  const query = useQuery({
    queryKey,
    queryFn: () => apiFetch<Capacity>(path),
    enabled: open && !save.isPending,
    refetchInterval: 15000,
    retry: false,
  })
  const state = query.data
  const value = draft === undefined ? state?.override : draft
  const number = new Intl.NumberFormat(i18n.language, {
    maximumFractionDigits: 2,
  })
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (save.isPending) return
        setOpen(next)
        setDraft(undefined)
        save.reset()
      }}
    >
      <DialogTrigger asChild>
        <Button size="sm" variant="outline">
          <RiEqualizerLine className="size-4" />
          {t("button")}
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t("title")}</DialogTitle>
          <DialogDescription>{t("description")}</DialogDescription>
        </DialogHeader>
        {query.isError ? (
          <div className="flex items-center justify-between gap-3 text-sm">
            <span role="alert">{t("loadError")}</span>
            <Button
              size="sm"
              variant="outline"
              loading={query.isFetching}
              onClick={() => void query.refetch()}
            >
              {common("retry")}
            </Button>
          </div>
        ) : !state ? (
          <p role="status" className="text-sm text-muted-foreground">
            {common("loading")}
          </p>
        ) : (
          <>
            <div className="space-y-3 rounded-xl bg-muted/50 p-4">
              <dl className="grid grid-cols-3 gap-3">
                {(
                  [
                    [t("limit"), state.limit],
                    [t("running"), state.active],
                    [t("waiting"), state.waiting],
                  ] as const
                ).map(([label, count]) => (
                  <div key={label}>
                    <dt className="text-xs text-muted-foreground">{label}</dt>
                    <dd className="mt-1 text-xl font-medium tabular-nums">
                      {count ?? "…"}
                    </dd>
                  </div>
                ))}
              </dl>
              <p className="text-xs leading-5 text-muted-foreground">
                {state.host
                  ? t("host", {
                      cpus: state.host.cpus,
                      load: number.format(state.host.load),
                      available: number.format(state.host.availableMiB / 1024),
                      total: number.format(state.host.totalMiB / 1024),
                    })
                  : t("unavailable")}
              </p>
            </div>
            <div className="space-y-2">
              <Label htmlFor={controlId}>{t("mode")}</Label>
              <Select
                value={String(value ?? "auto")}
                onValueChange={(next) => {
                  save.reset()
                  setDraft(next === "auto" ? null : Number(next))
                }}
                disabled={save.isPending}
              >
                <SelectTrigger id={controlId} className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="auto">
                    {t("auto", { limit: state.recommended })}
                  </SelectItem>
                  {Array.from(
                    { length: state.max - state.min + 1 },
                    (_, index) => {
                      const limit = state.min + index
                      return (
                        <SelectItem key={limit} value={String(limit)}>
                          {limit}
                        </SelectItem>
                      )
                    }
                  )}
                </SelectContent>
              </Select>
              <p className="text-xs leading-5 text-muted-foreground">
                {t("hint")}
              </p>
              {value != null && value > state.recommended && (
                <p
                  role="status"
                  className="text-xs leading-5 text-amber-700 dark:text-amber-400"
                >
                  {t("warning")}
                </p>
              )}
              {save.isError && (
                <p role="alert" className="text-sm text-destructive">
                  {t("saveError")}
                </p>
              )}
            </div>
            <DialogFooter>
              <Button
                variant="outline"
                onClick={() => setOpen(false)}
                disabled={save.isPending}
              >
                {common("close")}
              </Button>
              <Button
                loading={save.isPending}
                disabled={value === state.override}
                onClick={() => save.mutate(value ?? null)}
              >
                {common("save")}
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
