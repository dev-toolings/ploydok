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
import { DeleteDialog } from "../i18n/delete-dialog"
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
  const [creating, setCreating] = React.useState(false)
  const [deleting, setDeleting] = React.useState<ApplicationEnvironment | null>(
    null
  )
  const [name, setName] = React.useState("")
  const { project, environmentId, canManage } = overview
  const options = project.environments ?? []
  const current = options.find((e) => e.id === environmentId)
  const change = useMutation({
    mutationFn: async (removed?: ApplicationEnvironment) => {
      const url = `/application-projects/${encodeURIComponent(project.id)}/environments`
      const query = "?organizationId=" + encodeURIComponent(organizationId)
      if (removed) {
        await apiFetch(url + "/" + encodeURIComponent(removed.id) + query, {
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
      setCreating(false)
    },
  })
  const submit = usePendingAction(() => change.mutateAsync(undefined))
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
              <DropdownMenuItem onSelect={() => {
                  change.reset()
                  setName("")
                  setCreating(true)
                }}>
                <RiAddLine />
                {t("environments.create")}
              </DropdownMenuItem>
              {current && (
                <DropdownMenuItem
                  variant="destructive"
                  onSelect={() => setDeleting(current)}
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
        open={creating}
        onOpenChange={(v) => {
          if (!v && !change.isPending) setCreating(false)
        }}
      >
        <DialogContent className="sm:max-w-md">
          <form
            className="grid min-w-0 gap-4"
            onSubmit={(event) => {
              event.preventDefault()
              if (!submit.pending) void submit.run().catch(() => undefined)
            }}
          >
            <DialogHeader>
              <DialogTitle>{t("environments.create")}</DialogTitle>
              <DialogDescription>{t("environments.hint")}</DialogDescription>
            </DialogHeader>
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
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error instanceof ApiError &&
                error.code === "ENVIRONMENT_NAME_TAKEN"
                  ? t("environments.duplicate")
                  : error.message}
              </p>
            )}
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setCreating(false)}
                disabled={change.isPending}
              >
                {t("common:cancel")}
              </Button>
              <Button
                loading={submit.pending}
                type="submit"
                disabled={!name.trim()}
              >
                {t("environments.create")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      <DeleteDialog
        kind="environment"
        name={deleting?.name ?? ""}
        open={deleting !== null}
        onOpenChange={(v) => {
          if (!v) setDeleting(null)
        }}
        errorMessage={(failure) =>
          failure instanceof ApiError && failure.code === "ENVIRONMENT_NOT_EMPTY"
            ? t("environments.occupied")
            : (failure as Error).message
        }
        onConfirm={() => (deleting ? change.mutateAsync(deleting) : undefined)}
      />
    </>
  )
}
