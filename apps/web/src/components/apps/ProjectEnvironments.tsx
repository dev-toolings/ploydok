// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { useTranslation } from "react-i18next"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import {
  RiAddLine,
  RiArrowDownSLine,
  RiCheckLine,
  RiDeleteBinLine,
  RiStackLine,
} from "@remixicon/react"
import { toast } from "sonner"
import { Button } from "@workspace/ui/components/button"
import { Input } from "@workspace/ui/components/input"
import { Label } from "@workspace/ui/components/label"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@workspace/ui/components/dropdown-menu"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../i18n/dialog"
import { usePendingAction } from "../../lib/hooks/use-pending-action"
import { ApiError, apiFetch } from "../../lib/api"
import type { ApplicationEnvironment, ProjectOverview } from "@ploydok/shared"

export function ProjectEnvironments({
  organizationId,
  overview,
  select,
}: {
  organizationId: string
  overview: ProjectOverview
  select: (id?: string) => Promise<void>
}) {
  const { t } = useTranslation("apps")
  const client = useQueryClient()
  const [dialog, setDialog] = React.useState<"create" | "delete" | null>(null)
  const [name, setName] = React.useState("")
  const { project, environmentId, canManage } = overview
  const options = project.environments ?? []
  const current = options.find((e) => e.id === environmentId)
  const change = useMutation({
    mutationFn: async (kind: "create" | "delete") => {
      const url = `/application-projects/${encodeURIComponent(project.id)}/environments`
      const query = "?organizationId=" + encodeURIComponent(organizationId)
      if (kind === "delete" && current) {
        await apiFetch(url + "/" + encodeURIComponent(current.id) + query, {
          method: "DELETE",
        })
        return undefined
      }
      const result = await apiFetch<{ environment: ApplicationEnvironment }>(
        url + query,
        { method: "POST", body: { name: name.trim() } }
      )
      return result.environment.id
    },
    onSuccess: async (id) => {
      await select(id)
      await client.invalidateQueries({
        queryKey: ["application-projects", organizationId],
      })
      toast.success(t(id ? "environments.created" : "environments.deleted"))
      setDialog(null)
    },
  })
  const submit = usePendingAction((kind: "create" | "delete") =>
    change.mutateAsync(kind)
  )
  function open(kind: "create" | "delete") {
    change.reset()
    setName("")
    setDialog(kind)
  }
  const removing = dialog === "delete"
  const title = removing
    ? t("environments.delete", { name: current?.name })
    : t("environments.create")
  const error = change.error
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button size="sm" variant="outline" className="max-w-60">
            <RiStackLine />
            <span className="truncate">
              {current?.name ?? t("environments.production")}
            </span>
            <RiArrowDownSLine />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="max-w-72 min-w-52">
          <DropdownMenuItem onSelect={() => void select()}>
            {t("environments.production")}
            {!current && <RiCheckLine className="ml-auto" />}
          </DropdownMenuItem>
          {options.map((env) => (
            <DropdownMenuItem key={env.id} onSelect={() => void select(env.id)}>
              <span className="truncate">{env.name}</span>
              {env.id === environmentId && <RiCheckLine className="ml-auto" />}
            </DropdownMenuItem>
          ))}
          {canManage && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => open("create")}>
                <RiAddLine />
                {t("environments.create")}
              </DropdownMenuItem>
              {current && (
                <DropdownMenuItem
                  variant="destructive"
                  onSelect={() => open("delete")}
                >
                  <RiDeleteBinLine />
                  {t("environments.remove")}
                </DropdownMenuItem>
              )}
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      <Dialog
        open={dialog !== null}
        onOpenChange={(v) => {
          if (!v && !change.isPending) setDialog(null)
        }}
      >
        <DialogContent className="sm:max-w-md">
          <form
            className="grid min-w-0 gap-4"
            onSubmit={(event) => {
              event.preventDefault()
              if (dialog && !submit.pending)
                void submit.run(dialog).catch(() => undefined)
            }}
          >
            <DialogHeader>
              <DialogTitle className="break-all">{title}</DialogTitle>
              <DialogDescription>
                {t(removing ? "environments.deleteHint" : "environments.hint")}
              </DialogDescription>
            </DialogHeader>
            {!removing && (
              <div className="grid gap-2">
                <Label htmlFor="env-name">{t("environments.name")}</Label>
                <Input
                  required
                  id="env-name"
                  maxLength={64}
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                />
              </div>
            )}
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error instanceof ApiError &&
                error.code === "ENVIRONMENT_NAME_TAKEN"
                  ? t("environments.duplicate")
                  : error instanceof ApiError &&
                      error.code === "ENVIRONMENT_NOT_EMPTY"
                    ? t("environments.occupied")
                    : error.message}
              </p>
            )}
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setDialog(null)}
                disabled={change.isPending}
              >
                {t("common:cancel")}
              </Button>
              <Button
                variant={removing ? "destructive" : "default"}
                loading={submit.pending}
                type="submit"
                disabled={!removing && !name.trim()}
              >
                {removing ? t("common:delete") : title}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  )
}
