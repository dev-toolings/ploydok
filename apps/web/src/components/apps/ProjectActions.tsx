// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { Link } from "@tanstack/react-router"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import {
  RiAddLine,
  RiDatabase2Line,
  RiFolderAddLine,
  RiShapesLine,
  RiWindowLine,
} from "@remixicon/react"
import { Button } from "@workspace/ui/components/button"
import { Input } from "@workspace/ui/components/input"
import { Label } from "@workspace/ui/components/label"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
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
import { CreateDatabaseDialog } from "../databases/CreateDatabaseDialog"
import { ApiError } from "../../lib/api"
import { useProjectAction } from "../../lib/application-projects"
import { ApplicationProjectSelect } from "./ApplicationProjectSelect"
import { CreateAppModal } from "./CreateAppModal"
import { DeleteResourcesDialog } from "./DeleteResourcesDialog"
import type {
  ApplicationProject,
  ResourceRef,
} from "../../lib/application-projects"
import type { NamedResource } from "../../lib/resource-deletion"

export type ProjectDialog =
  | { kind: "app" | "database"; projectId?: string; environmentId?: string }
  | { kind: "create" }
  | { kind: "delete"; project: ApplicationProject }
  | { kind: "move"; resources: Array<ResourceRef> }
  | { kind: "delete-resources"; resources: Array<NamedResource> }

export function NewResourceMenu({
  orgSlug,
  project,
  environmentId,
  showLabel,
  onOpen,
}: {
  orgSlug: string
  project?: ApplicationProject
  environmentId?: string
  showLabel?: boolean
  onOpen: (dialog: ProjectDialog) => void
}) {
  const { t } = useTranslation("apps")
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        {project && !showLabel ? (
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={t("projects.addTo", { name: project.name })}
          >
            <RiAddLine />
          </Button>
        ) : (
          <Button size="sm">
            <RiAddLine />
            {t("projects.new")}
          </Button>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {!project && (
          <DropdownMenuItem onSelect={() => onOpen({ kind: "create" })}>
            <RiFolderAddLine />
            {t("projects.field")}
          </DropdownMenuItem>
        )}
        <DropdownMenuItem
          onSelect={() =>
            onOpen({ kind: "app", projectId: project?.id, environmentId })
          }
        >
          <RiWindowLine />
          {t("projects.app")}
        </DropdownMenuItem>
        <DropdownMenuItem
          onSelect={() =>
            onOpen({ kind: "database", projectId: project?.id, environmentId })
          }
        >
          <RiDatabase2Line />
          {t("projects.database")}
        </DropdownMenuItem>
        <DropdownMenuItem asChild>
          <Link
            to="/orgs/$orgSlug/services"
            params={{ orgSlug }}
            search={
              project
                ? {
                    marketplace: true,
                    applicationProjectId: project.id,
                    applicationEnvironmentId: environmentId,
                  }
                : { marketplace: true }
            }
          >
            <RiShapesLine />
            {t("projects.service")}
          </Link>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export function ProjectActions({
  dialog,
  organizationId,
  close,
}: {
  dialog: ProjectDialog
  organizationId: string
  close: (changed: boolean) => void
}) {
  const { t } = useTranslation("apps")
  const [name, setName] = React.useState("")
  const [destination, setDestination] = React.useState("")
  const [environmentId, setEnvironmentId] = React.useState("")
  const action = useProjectAction(organizationId)
  const cancel = () => {
    if (!action.isPending) close(false)
  }
  if (dialog.kind === "app") {
    return (
      <CreateAppModal
        open
        organizationId={organizationId}
        initialApplicationProjectId={dialog.projectId}
        initialApplicationEnvironmentId={dialog.environmentId}
        onClose={cancel}
      />
    )
  }
  if (dialog.kind === "database") {
    return (
      <CreateDatabaseDialog
        open
        organizationId={organizationId}
        initialApplicationProjectId={dialog.projectId}
        initialApplicationEnvironmentId={dialog.environmentId}
        onClose={cancel}
      />
    )
  }
  if (dialog.kind === "delete-resources") {
    return <DeleteResourcesDialog resources={dialog.resources} close={close} />
  }
  const title =
    dialog.kind === "delete"
      ? t("projects.deleteTitle", { name: dialog.project.name })
      : dialog.kind === "move"
        ? t("projects.moveTitle", { count: dialog.resources.length })
        : t("projects.create")
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) cancel()
      }}
    >
      <DialogContent className="sm:max-w-md">
        <form
          className="grid min-w-0 gap-5"
          onSubmit={(event) => {
            event.preventDefault()
            if (action.isPending) return
            action.mutate(
              dialog.kind === "move"
                ? {
                    ...dialog,
                    projectId: destination || null,
                    environmentId: environmentId || null,
                  }
                : dialog.kind === "delete"
                  ? dialog
                  : { kind: "create", name: name.trim() },
              {
                onSuccess: () => {
                  toast.success(
                    dialog.kind === "move"
                      ? t("projects.moved")
                      : dialog.kind === "delete"
                        ? t("projects.deleted")
                        : t("projects.created")
                  )
                  close(true)
                },
              }
            )
          }}
        >
          <DialogHeader>
            <DialogTitle className="break-all">{title}</DialogTitle>
            <DialogDescription>
              {dialog.kind === "delete"
                ? t("projects.deleteHint")
                : dialog.kind === "move"
                  ? t("projects.moveHint")
                  : t("projects.createHint")}
            </DialogDescription>
          </DialogHeader>
          {dialog.kind === "create" && (
            <div className="grid gap-2">
              <Label htmlFor="project-name">{t("projects.name")}</Label>
              <Input
                required
                maxLength={80}
                id="project-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </div>
          )}
          {dialog.kind === "move" && (
            <ApplicationProjectSelect
              organizationId={organizationId}
              value={destination}
              environmentId={environmentId}
              onEnvironmentChange={setEnvironmentId}
              onChange={setDestination}
              disabled={action.isPending}
            />
          )}
          {action.error && (
            <p role="alert" className="text-sm text-destructive">
              {action.error instanceof ApiError &&
              action.error.code === "PROJECT_NAME_TAKEN"
                ? t("projects.duplicate")
                : action.error.message}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={cancel}>
              {t("common:cancel")}
            </Button>
            <Button
              type="submit"
              loading={action.isPending}
              variant={dialog.kind === "delete" ? "destructive" : "default"}
              disabled={dialog.kind === "create" && !name.trim()}
            >
              {dialog.kind === "delete"
                ? t("common:delete")
                : dialog.kind === "move"
                  ? t("projects.move")
                  : t("projects.create")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
