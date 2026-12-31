// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { useTranslation } from "react-i18next"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  RiAddLine,
  RiDeleteBinLine,
  RiEditLine,
  RiLockLine,
} from "@remixicon/react"
import { toast } from "sonner"
import { Button } from "@workspace/ui/components/button"
import { Badge } from "@workspace/ui/components/badge"
import { Label } from "@workspace/ui/components/label"
import { Input } from "@workspace/ui/components/input"
import { Skeleton } from "@workspace/ui/components/skeleton"
import { ShellPanel } from "../layout/AppShell"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../i18n/dialog"
import { DeleteDialog } from "../i18n/delete-dialog"
import { apiFetch } from "../../lib/api"
import { projectPath } from "../../lib/application-projects"
import { LocalDateTime } from "../../lib/time-zone"
import type { ProjectOverview } from "@ploydok/shared"

interface Variable {
  key: string
  scope: "project" | "environment"
  updatedAt: string
}
interface Action {
  kind: "create" | "replace" | "delete"
  scope: Variable["scope"]
  key: string
}

export default function SharedVariables({
  organizationId,
  overview,
}: {
  organizationId: string
  overview: ProjectOverview
}) {
  const { t } = useTranslation("apps")
  const { project, environmentId } = overview
  const environment =
    project.environments?.find((e) => e.id === environmentId)?.name ??
    t("environments.production")
  const path = projectPath(
    organizationId,
    project.id,
    "variables",
    environmentId
  )
  const client = useQueryClient()
  const queryKey = ["application-projects", organizationId, project.id]
  const query = useQuery({
    queryKey: [...queryKey, "variables", environmentId],
    queryFn: () => apiFetch<{ variables: Array<Variable> }>(path),
    staleTime: 0,
  })
  const [dialog, setDialog] = React.useState<Action | null>(null)
  const input = React.useRef<HTMLInputElement>(null)
  const change = useMutation({
    mutationFn: async ({ key, scope, kind }: Action) => {
      const body =
        kind === "delete"
          ? { key, scope }
          : { key, scope, value: input.current?.value }
      await apiFetch(path, {
        method: kind === "delete" ? "DELETE" : "PUT",
        body,
      })
    },
    onSuccess: async (_, action) => {
      await client.invalidateQueries({ queryKey })
      toast.success(
        t(action.kind === "delete" ? "variables.deleted" : "variables.saved")
      )
      setDialog(null)
    },
    gcTime: 0,
  })
  function open(action: Action) {
    change.reset()
    setDialog(action)
  }
  if (query.isLoading)
    return <Skeleton className="h-52 w-full" aria-label={t("common:loading")} />
  if (!query.data || query.error)
    return (
      <div
        role="alert"
        className="flex items-center gap-2 text-sm text-destructive"
      >
        {query.error?.message}
        <Button
          variant="outline"
          loading={query.isFetching}
          onClick={() => void query.refetch()}
        >
          {t("common:retry")}
        </Button>
      </div>
    )
  const variables = query.data.variables
  const duplicate =
    dialog?.kind === "create" &&
    variables.some(
      (row) => row.scope === dialog.scope && row.key === dialog.key
    )
  return (
    <>
      <p className="max-w-3xl text-sm text-muted-foreground">
        {t("variables.hint")}
      </p>
      {(["environment", "project"] as const).map((scope) => {
        const rows = variables.filter((v) => v.scope === scope)
        return (
          <ShellPanel
            key={scope}
            title={
              scope === "environment"
                ? t("variables.inEnvironment", { name: environment })
                : t("variables.inProject")
            }
            description={
              scope === "environment"
                ? t("variables.priority")
                : t("variables.shared")
            }
            action={
              <Button
                variant="outline"
                size="sm"
                onClick={() => open({ kind: "create", key: "", scope })}
              >
                <RiAddLine />
                {t("variables.add")}
              </Button>
            }
          >
            {!rows.length ? (
              <p className="rounded-xl bg-panel-inset p-4 text-sm text-muted-foreground">
                {t("variables.empty")}
              </p>
            ) : (
              <ul className="divide-y divide-border rounded-xl bg-panel-inset">
                {rows.map((row) => (
                  <li
                    key={row.key}
                    className="flex flex-wrap items-center gap-3 p-3"
                  >
                    <RiLockLine
                      className="size-4 text-muted-foreground"
                      aria-hidden="true"
                    />
                    <code
                      className="min-w-0 flex-1 truncate font-mono text-sm"
                      title={row.key}
                    >
                      {row.key}
                    </code>
                    {scope === "project" &&
                      variables.some(
                        (v) => v.scope === "environment" && v.key === row.key
                      ) && (
                        <Badge variant="secondary">
                          {t("variables.overridden")}
                        </Badge>
                      )}
                    <span className="hidden text-xs text-muted-foreground sm:inline">
                      <LocalDateTime value={row.updatedAt} />
                    </span>
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      aria-label={t("variables.replace", { key: row.key })}
                      onClick={() =>
                        open({ kind: "replace", scope, key: row.key })
                      }
                    >
                      <RiEditLine />
                    </Button>
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      aria-label={t("variables.delete", { key: row.key })}
                      onClick={() =>
                        open({ kind: "delete", scope, key: row.key })
                      }
                    >
                      <RiDeleteBinLine />
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </ShellPanel>
        )
      })}
      <DeleteDialog
        kind="variable"
        name={dialog?.kind === "delete" ? dialog.key : ""}
        open={dialog?.kind === "delete"}
        onOpenChange={(v) => {
          if (!v) setDialog(null)
        }}
        onConfirm={() => (dialog ? change.mutateAsync(dialog) : undefined)}
      />
      {dialog && dialog.kind !== "delete" && (
        <Dialog
          open
          onOpenChange={(v) => {
            if (!v && !change.isPending) setDialog(null)
          }}
        >
          <DialogContent className="sm:max-w-md">
            <form
              className="grid min-w-0 gap-4"
              autoComplete="off"
              onSubmit={(event) => {
                event.preventDefault()
                if (!change.isPending && !duplicate) change.mutate(dialog)
              }}
            >
              <DialogHeader>
                <DialogTitle className="break-all">
                  {dialog.kind === "create"
                    ? t("variables.add")
                    : t(`variables.${dialog.kind}`, { key: dialog.key })}
                </DialogTitle>
                <DialogDescription>
                  {dialog.scope === "project"
                    ? t("variables.inProject")
                    : t("variables.inEnvironment", { name: environment })}{" "}
                  · {t("variables.next")}
                </DialogDescription>
              </DialogHeader>
              {dialog.kind === "create" && (
                <div className="grid gap-2">
                  <Label htmlFor="shared-key">{t("variables.key")}</Label>
                  <Input
                    required
                    className="font-mono"
                    id="shared-key"
                    maxLength={128}
                    pattern="[A-Z][A-Z0-9_]*"
                    placeholder="API_ORIGIN"
                    value={dialog.key}
                    onChange={(event) =>
                      setDialog({
                        ...dialog,
                        key: event.target.value.trim().toUpperCase(),
                      })
                    }
                  />
                  {duplicate && (
                    <p className="text-sm text-destructive" role="alert">
                      {t("variables.duplicate")}
                    </p>
                  )}
                </div>
              )}
              <div className="grid gap-2">
                <Label htmlFor="shared-value">{t("variables.value")}</Label>
                <Input
                  ref={input}
                  id="shared-value"
                  name="value"
                  className="font-mono"
                  type="password"
                  autoComplete="new-password"
                  maxLength={16384}
                  required
                />
              </div>
              {change.error && (
                <p role="alert" className="text-sm text-destructive">
                  {change.error.message}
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
                  type="submit"
                  loading={change.isPending}
                  disabled={!dialog.key || duplicate}
                >
                  {t("common:save")}
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      )}
    </>
  )
}
