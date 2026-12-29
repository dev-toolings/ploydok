// SPDX-License-Identifier: AGPL-3.0-only
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useMatches } from "@tanstack/react-router"
import { toast } from "sonner"
import { apiFetch } from "./api"
import i18n from "./i18n"
import { useSessionMe } from "./auth"
import type { ApiError } from "./api"
import type {
  CreateOrganizationBody,
  DeleteOrganizationBody,
  OrganizationDeletionPreview,
  OrganizationResponse,
  OrganizationSummary,
  OrganizationsResponse,
  UpdateOrganizationResponse,
} from "@ploydok/shared"

export function organizationDashboardPath(orgSlug: string): string {
  return `/orgs/${orgSlug}/dashboard`
}

export function organizationPath(
  orgSlug: string,
  suffix = "dashboard"
): string {
  return `/orgs/${orgSlug}/${suffix.replace(/^\/+/, "")}`
}

export function appDeploymentPath(
  orgSlug: string,
  appId: string,
  buildId: string
): string {
  return organizationPath(
    orgSlug,
    `apps/${appId}/deployments/${encodeURIComponent(buildId)}`
  )
}

export function replaceOrganizationInPath(
  pathname: string,
  orgSlug: string
): string {
  if (pathname.startsWith("/orgs/")) {
    return pathname.replace(/^\/orgs\/[^/]+/, `/orgs/${orgSlug}`)
  }
  return organizationDashboardPath(orgSlug)
}

export function useOrganizations() {
  return useQuery<Array<OrganizationSummary>, ApiError>({
    queryKey: ["organizations"],
    queryFn: async () => {
      const data = await apiFetch<OrganizationsResponse>("/organizations")
      return data.organizations
    },
    staleTime: 30_000,
  })
}

export function useCreateOrganization() {
  const qc = useQueryClient()

  return useMutation<OrganizationSummary, ApiError, CreateOrganizationBody>({
    mutationFn: async (payload) => {
      const data = await apiFetch<OrganizationResponse>("/organizations", {
        method: "POST",
        body: payload,
      })
      return data.organization
    },
    onSuccess: async () => {
      toast.success(i18n.t("workspace:created"))
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["organizations"] }),
        // `me.default_organization` is cached for 60s and feeds the sidebar.
        qc.invalidateQueries({ queryKey: ["me"] }),
      ])
    },
    onError: (error) => {
      toast.error(error.message)
    },
  })
}

export interface RenameOrganizationVariables {
  slug: string
  name: string
  /** Regenerate the URL too. The server refuses on a non-pristine workspace. */
  reslug?: boolean
}

export function useRenameOrganization() {
  const qc = useQueryClient()

  return useMutation<
    UpdateOrganizationResponse,
    ApiError,
    RenameOrganizationVariables
  >({
    mutationFn: ({ slug, name, reslug }) =>
      apiFetch<UpdateOrganizationResponse>(`/organizations/${slug}`, {
        method: "PATCH",
        body: { name, reslug: reslug ?? false },
      }),
    onSuccess: async () => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["organizations"] }),
        qc.invalidateQueries({ queryKey: ["me"] }),
      ])
    },
    onError: (error) => {
      toast.error(error.message)
    },
  })
}

export function useOrganizationDeletionPreview(
  org: OrganizationSummary,
  open: boolean
) {
  return useQuery<OrganizationDeletionPreview, ApiError>({
    queryKey: ["organization-deletion-preview", org.id, org.slug],
    queryFn: () =>
      apiFetch<OrganizationDeletionPreview>(
        `/organizations/${encodeURIComponent(org.slug)}/deletion-preview`
      ),
    enabled: open,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  })
}

export function useDeleteOrganization() {
  const qc = useQueryClient()

  return useMutation<void, ApiError, { slug: string } & DeleteOrganizationBody>(
    {
      mutationFn: async ({ slug, confirm, revision }) => {
        await apiFetch<void>(`/organizations/${encodeURIComponent(slug)}`, {
          method: "DELETE",
          body: { confirm, revision },
        })
      },
      onSuccess: async () => {
        toast.success(i18n.t("workspace:deleted"))
        await Promise.all([
          qc.invalidateQueries({ queryKey: ["organizations"] }),
          qc.invalidateQueries({ queryKey: ["me"] }),
        ])
      },
    }
  )
}

export function useOrganizationBySlug(orgSlug: string) {
  return useQuery<OrganizationSummary, ApiError>({
    queryKey: ["organizations", orgSlug],
    queryFn: async () => {
      const data = await apiFetch<OrganizationResponse>(
        `/organizations/${orgSlug}`
      )
      return data.organization
    },
    enabled: Boolean(orgSlug),
    staleTime: 30_000,
  })
}

export function useCurrentOrganization(): OrganizationSummary | null {
  const matches = useMatches()
  const me = useSessionMe()

  const orgMatch = matches.find(
    (match) => match.routeId === "/_authed/orgs/$orgSlug"
  )
  const loaderData = orgMatch?.loaderData as
    { organization?: OrganizationSummary } | undefined
  return loaderData?.organization ?? me?.default_organization ?? null
}

export function useCurrentOrganizationSlug(): string | null {
  const matches = useMatches()
  const me = useSessionMe()

  const orgMatch = matches.find(
    (match) => match.routeId === "/_authed/orgs/$orgSlug"
  )
  const orgSlug = orgMatch?.params.orgSlug
  return orgSlug ?? me?.default_organization?.slug ?? null
}
