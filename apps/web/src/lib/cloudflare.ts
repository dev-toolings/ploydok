// SPDX-License-Identifier: AGPL-3.0-only
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"
import { ApiError, apiFetch } from "./api"
import i18n from "./i18n"
import type {
  CloudflareApplication,
  CloudflareConnection,
  CloudflareDnsRecord,
  CloudflareFeature,
  CloudflareOAuthClient,
  CloudflareTunnelList,
  CloudflareZone,
  R2Jurisdiction,
} from "@ploydok/shared"

const base = (org: string) => `/orgs/${encodeURIComponent(org)}/cloudflare`
const key = (org: string) => ["cloudflare", org] as const

export function cloudflareMessage(error: unknown): string {
  const code =
    error instanceof ApiError
      ? error.code
      : typeof error === "string"
        ? error
        : ""
  const id = "cloudflare:errors." + code
  const redirect =
    error instanceof ApiError && error.redirectUri
      ? error.redirectUri
      : typeof window !== "undefined"
        ? new URL("/cloudflare/callback", window.location.origin).toString()
        : ""
  return i18n.t(i18n.exists(id) ? id : "cloudflare:errors.CF_UNAVAILABLE", {
    redirect,
  })
}

export function useCloudflareConnection(org: string, enabled = true) {
  return useQuery({
    queryKey: [...key(org), "connection"],
    queryFn: () => apiFetch<CloudflareConnection>(base(org) + "/connection"),
    enabled: !!org && enabled,
    retry: false,
    staleTime: 30_000,
  })
}

export function useZones(org: string, enabled: boolean) {
  return useQuery({
    queryKey: [...key(org), "zones"],
    queryFn: async () =>
      (await apiFetch<{ zones: Array<CloudflareZone> }>(base(org) + "/zones"))
        .zones,
    enabled: !!org && enabled,
    retry: false,
    staleTime: 60_000,
  })
}

export function useCloudflareApplications(org: string, enabled: boolean) {
  return useQuery({
    queryKey: [...key(org), "applications"],
    queryFn: async () =>
      (
        await apiFetch<{ applications: Array<CloudflareApplication> }>(
          base(org) + "/applications"
        )
      ).applications,
    enabled,
    retry: false,
  })
}

const RETURN_KEY = "ploydok-cloudflare-return"
export const cloudflareTabs = ["applications", "dns", "tunnels"] as const
export type CloudflareTab = (typeof cloudflareTabs)[number]

/**
 * Returns the Cloudflare page where the owner grants the chosen access.
 * Remember the tab or storage form that requested access for this round trip.
 */
export async function requestCloudflareAccess(
  org: string,
  features: Array<CloudflareFeature>,
  returnTo?: CloudflareTab | "storage"
): Promise<string> {
  const { url } = await apiFetch<{ url: string }>(
    base(org) + "/connection/oauth",
    { method: "POST", body: { features } }
  )
  if (returnTo) sessionStorage.setItem(RETURN_KEY, returnTo)
  else sessionStorage.removeItem(RETURN_KEY)
  return url
}

/** Works once, so that a later connection does not land there too. */
export function takeCloudflareReturn(): CloudflareTab | "storage" | undefined {
  const value = sessionStorage.getItem(RETURN_KEY)
  sessionStorage.removeItem(RETURN_KEY)
  return value === "storage"
    ? value
    : cloudflareTabs.find((tab) => tab === value)
}

/** Ends the round trip. `error` is set when Cloudflare or we refused it. */
export function useCompleteCloudflareAccess() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (body: { state: string; code?: string }) =>
      apiFetch<{ orgSlug: string; error: string | null }>(
        "/cloudflare/oauth/complete",
        { method: "POST", body }
      ),
    onSuccess: ({ orgSlug, error }) => {
      qc.removeQueries({ queryKey: key(orgSlug) })
      if (!error) toast.success(i18n.t("cloudflare:connected"))
    },
  })
}

/** The OAuth application is shared by the instance. Administrators only. */
export function useCloudflareOAuthClient(enabled: boolean) {
  return useQuery({
    queryKey: ["cloudflare", "oauth-client"],
    queryFn: () => apiFetch<CloudflareOAuthClient>("/cloudflare/oauth/client"),
    enabled,
    retry: false,
  })
}

function useOAuthClientMutation<T>(
  mutationFn: (input: T) => Promise<unknown>,
  success: string
) {
  const qc = useQueryClient()
  return useMutation({
    gcTime: 0,
    mutationFn,
    onSuccess: async () => {
      // Every workspace depends on it.
      await qc.invalidateQueries({ queryKey: ["cloudflare"] })
      toast.success(i18n.t("cloudflare:client." + success))
    },
  })
}

export function useSaveCloudflareOAuthClient() {
  return useOAuthClientMutation(
    (body: { client_id: string; client_secret: string }) =>
      apiFetch("/cloudflare/oauth/client", { method: "PUT", body }),
    "saved"
  )
}

export function useRemoveCloudflareOAuthClient() {
  return useOAuthClientMutation<void>(
    () => apiFetch("/cloudflare/oauth/client", { method: "DELETE" }),
    "removed"
  )
}

export function useDnsRecords(org: string, zone: string) {
  return useQuery({
    queryKey: [...key(org), "records", zone],
    queryFn: async () =>
      (
        await apiFetch<{ records: Array<CloudflareDnsRecord> }>(
          base(org) + "/zones/" + zone + "/records"
        )
      ).records,
    enabled: !!zone,
    retry: false,
  })
}

export function useTunnels(org: string, accountId: string) {
  return useQuery({
    queryKey: [...key(org), "tunnels", accountId],
    queryFn: () =>
      apiFetch<CloudflareTunnelList>(
        base(org) + "/tunnels?accountId=" + accountId
      ),
    enabled: !!accountId,
    refetchInterval: 30_000,
    retry: false,
  })
}

export function useR2Buckets(
  org: string,
  accountId: string,
  jurisdiction: R2Jurisdiction
) {
  return useQuery({
    queryKey: [...key(org), "r2-buckets", accountId, jurisdiction],
    queryFn: async () =>
      (
        await apiFetch<{ buckets: Array<string> }>(
          `${base(org)}/r2/buckets?${new URLSearchParams({ accountId, jurisdiction })}`
        )
      ).buckets,
    enabled: !!accountId,
    retry: false,
  })
}

type Mutation = {
  path: string
  method: "PUT" | "POST" | "DELETE" | "PATCH"
  body?: object
  success?: string
}
export function useCloudflareAction<T = { warning?: string }>(org: string) {
  const qc = useQueryClient()
  return useMutation({
    gcTime: 0,
    mutationFn: ({ path, method, body }: Mutation) =>
      apiFetch<T>(base(org) + path, { method, ...(body ? { body } : {}) }),
    onSuccess: async (data, input) => {
      if (input.path === "/connection" && input.method === "POST") return
      if (input.path.startsWith("/connection"))
        qc.removeQueries({ queryKey: key(org), type: "inactive" })
      await qc.invalidateQueries({ queryKey: key(org) })
      if (input.path.startsWith("/tunnels") || input.path === "/connectors") {
        await qc.invalidateQueries({ queryKey: ["services"] })
      }
      if (
        data &&
        typeof data === "object" &&
        "warning" in data &&
        data.warning
      ) {
        toast.warning(cloudflareMessage(data.warning))
      } else if (input.success)
        toast.success(i18n.t("cloudflare:" + input.success))
    },
    onError: (error, input) => {
      if (input.path.includes("/routes"))
        void qc.invalidateQueries({ queryKey: [...key(org), "tunnels"] })
      toast.error(cloudflareMessage(error))
    },
  })
}
