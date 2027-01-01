// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { Link } from "@tanstack/react-router"
import { useTranslation } from "react-i18next"
import {
  RiDatabase2Line,
  RiDeleteBinLine,
  RiFolderTransferLine,
  RiSearchLine,
  RiShapesLine,
} from "@remixicon/react"
import { Button } from "@workspace/ui/components/button"
import { Checkbox } from "@workspace/ui/components/checkbox"
import { Input } from "@workspace/ui/components/input"
import { Skeleton } from "@workspace/ui/components/skeleton"
import {
  TreeView,
  TreeViewBranch,
  TreeViewItem,
} from "@workspace/ui/components/tree-view"
import { cn } from "@workspace/ui/lib/utils"
import { DatabaseStatusBadge } from "../databases/DatabaseStatusBadge"
import { ServiceStatusBadge } from "../services/ServiceStatusBadge"
import { resolveDisplayedAppState } from "../../lib/app-runtime"
import {
  productionEnvironment,
  projectEntryEnvironments,
} from "../../lib/application-projects"
import { organizationPath } from "../../lib/organizations"
import { NewResourceMenu } from "./ProjectActions"
import { AppStatusBadge } from "./AppStatusBadge"
import { AppIcon } from "./AppIcon"
import type { AppQuickLink, ContainerSnapshot } from "@ploydok/shared"
import type { ProjectDialog } from "./ProjectActions"
import type { AppListItem } from "../../lib/apps"
import type { Database } from "../../lib/databases"
import type { ServiceSummary } from "../../lib/services"
import type {
  ProjectInventory,
  ResourceRef,
} from "../../lib/application-projects"

interface Props {
  orgSlug: string
  inventory: ProjectInventory
  loadingExtras: boolean
  apps: Array<AppListItem>
  databases: Array<Database>
  services: Array<ServiceSummary>
  containers: Array<ContainerSnapshot>
  healthLoading?: boolean
  selected: Set<string>
  setSelected: (next: Set<string>) => void
  onOpen: (dialog: ProjectDialog) => void
}

interface Row extends ResourceRef {
  name: string
  detail: string
  path: string
  badge: React.ReactNode
  icon: React.ReactNode
  incident: boolean
  deleting?: boolean
  links?: Array<AppQuickLink>
}

function keyOf(row: ResourceRef) {
  return `${row.type}:${row.id}`
}

function rowsFor({
  apps,
  databases,
  services,
  containers,
  healthLoading,
}: Props): Array<Row> {
  const rows: Array<Row> = []
  for (const app of apps) {
    const deleting = app.status === "deleting"
    const { status, health } = resolveDisplayedAppState(app, containers)
    rows.push({
      type: "app",
      id: app.id,
      name: app.name,
      path: `apps/${app.id}/settings`,
      detail: [app.repoFullName ?? app.imageRef, app.branch, app.domain]
        .filter(Boolean)
        .join(" · "),
      badge: (
        <AppStatusBadge
          status={status ?? app.status}
          health={health}
          healthLoading={healthLoading}
          deletionQueued={app.deletionQueued}
        />
      ),
      icon: <AppIcon name={app.name} src={app.iconUrl} className="size-8" />,
      incident: !deleting && (status === "failed" || health === "unhealthy"),
      deleting,
      links: app.quickLinks?.slice(0, 3),
    })
  }
  for (const db of databases) {
    rows.push({
      type: "database",
      id: db.id,
      name: db.name,
      path: `databases/${db.id}`,
      detail: [db.kind, db.version, db.public_host].filter(Boolean).join(" · "),
      badge: (
        <DatabaseStatusBadge status={db.status} health={db.health_status} />
      ),
      icon: <RiDatabase2Line className="size-5" />,
      incident:
        db.status === "failed" ||
        db.status === "degraded" ||
        ["unhealthy", "degraded"].includes(db.health_status),
    })
  }
  for (const service of services) {
    rows.push({
      type: "service",
      id: service.id,
      name: service.name,
      path: `services/${service.id}`,
      detail: [service.template_id, service.domain].filter(Boolean).join(" · "),
      badge: <ServiceStatusBadge status={service.status} />,
      icon: <RiShapesLine className="size-5" />,
      incident: service.status === "failed",
      deleting: service.status === "deleting",
    })
  }
  return rows.sort((a, b) => a.name.localeCompare(b.name))
}

export function ResourceTree(props: Props) {
  const { inventory, selected, setSelected, onOpen, orgSlug } = props
  const { t } = useTranslation("apps")
  const [query, setQuery] = React.useState("")
  const [collapsed, setCollapsed] = React.useState(new Set<string>())
  const needle = query.trim().toLowerCase()
  const assignments = new Map(inventory.assignments.map((a) => [keyOf(a), a]))
  const entries = projectEntryEnvironments(inventory)
  const projects = new Map(inventory.projects.map((p) => [p.id, p]))
  const rows = rowsFor(props)
  const groups = new Map<string, Array<Row>>()
  for (const row of rows) {
    const assignment = assignments.get(keyOf(row))
    const id = assignment?.projectId ?? ""
    const environments = projects.get(id)?.environments
    if (environments?.length) {
      const environment = environments.find(
        (e) => e.id === assignment?.environmentId
      )
      row.detail = [
        environment?.name ?? t("environments.production"),
        row.detail,
      ]
        .filter(Boolean)
        .join(" · ")
    }
    const group = groups.get(id) ?? []
    group.push(row)
    groups.set(id, group)
  }

  const sections = [
    ...inventory.projects,
    { id: "", name: t("projects.unassigned") },
  ]
    .map((project) => {
      const items = groups.get(project.id) ?? []
      const match = project.name.toLowerCase().includes(needle)
      const visible = match
        ? items
        : items.filter((item) =>
            [item.name, item.detail, t(`projects.${item.type}`)].some((value) =>
              value.toLowerCase().includes(needle)
            )
          )
      return { project, visible, match }
    })
    .filter(
      ({ project, visible, match }) =>
        visible.length || (match && !!project.id) || (!needle && !project.id)
    )
  const selectable = sections
    .flatMap(({ visible }) => visible)
    .filter((row) => !row.deleting)
  const chosen = rows.filter((row) => selected.has(keyOf(row)) && !row.deleting)
  function selectAll(items: Array<Row>, label: string, className?: string) {
    const free = items.filter((row) => !row.deleting)
    const count = free.filter((row) => selected.has(keyOf(row))).length
    return (
      <Checkbox
        className={className}
        aria-label={label}
        disabled={!free.length}
        checked={count > 0 && (count === free.length ? true : "indeterminate")}
        onCheckedChange={(checked) => {
          const next = new Set(selected)
          for (const row of free) {
            if (checked) next.add(keyOf(row))
            else next.delete(keyOf(row))
          }
          setSelected(next)
        }}
      />
    )
  }
  function move(items: Array<Row>) {
    onOpen({
      kind: "move",
      resources: items.map(({ type, id }) => ({ type, id })),
    })
  }
  return (
    <div className="grid min-w-0 gap-4" aria-busy={props.loadingExtras}>
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-0 grow sm:max-w-md">
          <RiSearchLine
            aria-hidden="true"
            className="absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            type="search"
            className="pl-9"
            aria-label={t("projects.search")}
            placeholder={t("projects.search")}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value)
              setCollapsed(new Set())
              setSelected(new Set())
            }}
          />
        </div>
        {inventory.canManage &&
          sections.length > 1 &&
          selectable.length > 0 && (
            <label className="flex cursor-pointer items-center gap-2 px-2 text-sm">
              {selectAll(selectable, t("projects.selectAll"))}
              {t("projects.selectAll")}
            </label>
          )}
        {inventory.canManage && chosen.length > 0 && (
          <>
            <Button size="sm" onClick={() => move(chosen)}>
              <RiFolderTransferLine />
              {t("projects.moveTitle", { count: chosen.length })}
            </Button>
            <Button
              size="sm"
              variant="destructive"
              onClick={() =>
                onOpen({
                  kind: "delete-resources",
                  resources: chosen.map(({ type, id, name }) => ({
                    type,
                    id,
                    name,
                  })),
                })
              }
            >
              <RiDeleteBinLine />
              {t("projects.deleteSelected", { count: chosen.length })}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => setSelected(new Set())}
            >
              {t("common:cancel")}
            </Button>
          </>
        )}
      </div>
      {sections.length === 0 && !props.loadingExtras && (
        <p
          role="status"
          className="py-8 text-center text-sm text-muted-foreground"
        >
          {t("projects.noResults")}
        </p>
      )}
      {sections.length > 0 && (
        <TreeView>
          {sections.map(({ project, visible }) => {
            const open = !collapsed.has(project.id)
            const incidents = visible.filter((item) => item.incident).length
            return (
              <TreeViewBranch
                key={project.id}
                open={open}
                onOpenChange={(next) => {
                  const ids = new Set(collapsed)
                  if (next) ids.delete(project.id)
                  else ids.add(project.id)
                  setCollapsed(ids)
                }}
                toggleLabel={t("projectView.toggle", { name: project.name })}
                leading={
                  inventory.canManage &&
                  selectAll(
                    visible,
                    t("projects.selectAllIn", { name: project.name }),
                    "after:-inset-1"
                  )
                }
                label={
                  <h2 className="flex min-w-0 flex-1 items-center gap-2">
                    {project.id ? (
                      <Link
                        to="/orgs/$orgSlug/projects/$projectId"
                        params={{ orgSlug, projectId: project.id }}
                        search={{
                          environmentId:
                            entries.get(project.id) ?? productionEnvironment,
                        }}
                        className="truncate rounded-sm py-1 text-sm font-medium hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        {project.name}
                      </Link>
                    ) : (
                      <span className="truncate text-sm font-medium">
                        {project.name}
                      </span>
                    )}
                    {props.loadingExtras ? (
                      <Skeleton className="h-3 w-4" />
                    ) : (
                      <span className="text-xs text-muted-foreground">
                        {visible.length}
                      </span>
                    )}
                    {incidents > 0 && (
                      <span className="ml-auto text-xs text-destructive">
                        {t("projects.incidents", { count: incidents })}
                      </span>
                    )}
                  </h2>
                }
                actions={
                  inventory.canManage &&
                  project.id && (
                    <>
                      <NewResourceMenu
                        project={project}
                        orgSlug={orgSlug}
                        onOpen={onOpen}
                      />
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label={t("projects.deleteTitle", {
                          name: project.name,
                        })}
                        onClick={() => onOpen({ kind: "delete", project })}
                      >
                        <RiDeleteBinLine />
                      </Button>
                    </>
                  )
                }
              >
                {!visible.length && !props.loadingExtras && (
                  <TreeViewItem className="min-h-9 text-sm text-muted-foreground">
                    {t("projects.empty")}
                  </TreeViewItem>
                )}
                {visible.map((row) => {
                  const key = keyOf(row)
                  return (
                    <TreeViewItem
                      key={key}
                      aria-busy={row.deleting}
                      className={
                        row.deleting
                          ? "cursor-not-allowed hover:bg-transparent"
                          : undefined
                      }
                    >
                      {inventory.canManage && (
                        <Checkbox
                          aria-label={t("projects.select", { name: row.name })}
                          checked={selected.has(key)}
                          disabled={row.deleting}
                          onCheckedChange={(checked) => {
                            const next = new Set(selected)
                            if (checked) next.add(key)
                            else next.delete(key)
                            setSelected(next)
                          }}
                        />
                      )}
                      <div className="min-w-0 flex-1">
                        <Link
                          to={organizationPath(orgSlug, row.path) as never}
                          disabled={row.deleting}
                          className="flex min-w-0 flex-wrap items-center gap-2 rounded-lg p-1.5 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset aria-disabled:cursor-not-allowed sm:gap-3"
                        >
                          <span
                            className={cn(
                              "hidden size-8 shrink-0 items-center justify-center text-muted-foreground sm:flex",
                              row.deleting && "opacity-50 grayscale"
                            )}
                          >
                            {row.icon}
                          </span>
                          <span className="min-w-0 flex-1 basis-36">
                            <span
                              className={cn(
                                "block truncate text-sm font-medium",
                                row.deleting && "text-muted-foreground"
                              )}
                            >
                              {row.name}
                            </span>
                            <span className="block truncate text-xs text-muted-foreground">
                              {[t(`projects.${row.type}`), row.detail]
                                .filter(Boolean)
                                .join(" · ")}
                            </span>
                          </span>
                          {row.badge}
                        </Link>
                        {!row.deleting && !!row.links?.length && (
                          <div className="flex flex-wrap gap-2 px-2 sm:pl-12">
                            {row.links.map((link) => (
                              <a
                                key={link.url + link.label}
                                className="truncate text-xs text-muted-foreground underline"
                                href={link.url}
                                target="_blank"
                                rel="noopener noreferrer"
                              >
                                {link.label}
                              </a>
                            ))}
                          </div>
                        )}
                      </div>
                      {inventory.canManage && (
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          disabled={row.deleting}
                          aria-label={t("projects.moveOne", { name: row.name })}
                          onClick={() => move([row])}
                        >
                          <RiFolderTransferLine />
                        </Button>
                      )}
                    </TreeViewItem>
                  )
                })}
              </TreeViewBranch>
            )
          })}
        </TreeView>
      )}
    </div>
  )
}
