// SPDX-License-Identifier: AGPL-3.0-only
import {
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query"
import { apiFetch } from "./api"

export interface ApplicationProject {
  id: string
  name: string
  environments?: Array<{ id: string; name: string }>
}
export interface ResourceRef {
  type: "app" | "database" | "service"
  id: string
}
export interface ProjectInventory {
  projects: Array<ApplicationProject>
  assignments: Array<
    ResourceRef & { projectId: string; environmentId?: string }
  >
  canManage: boolean
}

export function applicationProjectsQuery(organizationId: string | undefined) {
  return queryOptions({
    queryKey: ["application-projects", organizationId],
    enabled: Boolean(organizationId),
    queryFn: () =>
      apiFetch<ProjectInventory>(
        `/application-projects?organizationId=${encodeURIComponent(organizationId!)}`,
        { priority: "high" }
      ),
  })
}

export function useApplicationProjects(organizationId: string | undefined) {
  return useQuery(applicationProjectsQuery(organizationId))
}

type ProjectAction =
  | { kind: "create"; name: string }
  | { kind: "delete"; project: ApplicationProject }
  | {
      kind: "move"
      resources: Array<ResourceRef>
      projectId: string | null
      environmentId?: string | null
    }

export function useProjectAction(organizationId: string) {
  const client = useQueryClient()
  return useMutation({
    mutationFn: async (action: ProjectAction) => {
      if (action.kind === "delete") {
        await apiFetch(
          `/application-projects/${encodeURIComponent(action.project.id)}?organizationId=${encodeURIComponent(organizationId)}`,
          { method: "DELETE" }
        )
        return
      }
      const { kind, ...body } = action
      await apiFetch(
        kind === "move"
          ? "/application-projects/move"
          : "/application-projects",
        {
          method: "POST",
          body: { organizationId, ...body },
        }
      )
    },
    onSuccess: () =>
      client.invalidateQueries({
        queryKey: ["application-projects", organizationId],
      }),
  })
}

export function projectPath(
  organizationId: string,
  projectId: string,
  section: "overview" | "dependencies" | "variables",
  environmentId?: string | null
) {
  const params = new URLSearchParams({ organizationId })
  if (environmentId) params.set("environmentId", environmentId)
  return `/application-projects/${encodeURIComponent(projectId)}/${section}?${params}`
}
