// SPDX-License-Identifier: AGPL-3.0-only
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"
import { apiFetch } from "./api"
import { invalidateGetCache } from "./api/client"
import { cloudflareMessage } from "./cloudflare"
import i18n from "./i18n"
import { notifyMutationError } from "./second-factor-toast"
import type { QueryClient } from "@tanstack/react-query"
import type { ApiError } from "./api"

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type TlsStatus = "pending" | "issued" | "failed" | "not_required"
export type TlsMode = "http01" | "dns01"
/** "auto" lets the API pick the challenge; it always stores a TlsMode. */
export type TlsModeInput = "auto" | TlsMode
export type DomainAccess = "direct" | "cloudflare" | "tunnel" | "unknown"

export interface Domain {
  id: string
  hostname: string
  tlsStatus: TlsStatus
  tlsMode: TlsMode
  dns01Provider: string | null
  verifyToken: string | null
  verifyError: string | null
  createdAt: string | null
}

interface DomainsResponse {
  domains: Array<Domain>
}

/** What the API did in the workspace's Cloudflare account. */
type DomainDnsResult = "created" | "exists" | "conflict" | "skipped" | "failed"

interface DomainResponse {
  domain: Domain
  dns?: DomainDnsResult
}

export interface CreateDomainParams {
  hostname: string
  tls_mode?: TlsModeInput
  dns01_provider?: "cloudflare"
  wildcard?: boolean
  remove_cdn?: boolean
}

// ---------------------------------------------------------------------------
// Query key factory
// ---------------------------------------------------------------------------

export function domainsQueryKey(appId: string) {
  return ["apps", appId, "domains"] as const
}

// ---------------------------------------------------------------------------
// useDomains — GET /apps/:id/domains
// ---------------------------------------------------------------------------

export function useDomains(appId: string) {
  return useQuery<Array<Domain>, ApiError>({
    queryKey: domainsQueryKey(appId),
    queryFn: async () => {
      const data = await apiFetch<DomainsResponse>(`/apps/${appId}/domains`)
      return data.domains
    },
    enabled: Boolean(appId),
    staleTime: 30_000,
    refetchInterval: 15_000,
  })
}

// ---------------------------------------------------------------------------
// useDomainAccess: GET /apps/:id/domains/access (live DNS, so never polled)
// ---------------------------------------------------------------------------

export interface DomainAccessRow {
  hostname: string
  access: DomainAccess
  /** The CDN of the app uses it, and is removed with it. */
  cdn?: true
  /** Set for a hostname published through a Cloudflare tunnel. */
  tunnel?: "pending" | "configured" | "failed"
}
interface DomainAccessResponse {
  access: Array<DomainAccessRow>
  /** False when visitors can only reach this server through a tunnel. */
  directAccess: boolean
}

const accessQuery = (appId: string) => ({
  queryKey: [...domainsQueryKey(appId), "access"],
  queryFn: () =>
    apiFetch<DomainAccessResponse>(`/apps/${appId}/domains/access`),
  enabled: Boolean(appId),
  staleTime: 60_000,
})

export function useDomainAccess(appId: string) {
  return useQuery({ ...accessQuery(appId), select: (data) => data.access })
}

export function useDirectAccess(appId: string) {
  return useQuery({
    ...accessQuery(appId),
    select: (data) => data.directAccess,
  })
}

// ---------------------------------------------------------------------------
// Cloudflare tunnel: POST and DELETE /orgs/:slug/cloudflare/publications
// ---------------------------------------------------------------------------

/** Removing a hostname can also turn the CDN of the app off. */
function refreshApp(qc: QueryClient, appId: string) {
  for (const path of ["", "/cdn", "/cdn/cloudflare"])
    invalidateGetCache(`/apps/${appId}${path}`)
  return qc.invalidateQueries({ queryKey: ["apps", appId] })
}

type HostnameChange = { hostname: string; removeCdn?: boolean }

function useTunnelMutation<T>(
  org: string,
  appId: string,
  request: (base: string, change: HostnameChange) => Promise<T>,
  notify: (result: T) => void
) {
  const qc = useQueryClient()
  return useMutation<T, ApiError, HostnameChange>({
    mutationFn: (change) =>
      request(
        `/orgs/${encodeURIComponent(org)}/cloudflare/publications`,
        change
      ),
    onSuccess: notify,
    onError: (error) => {
      toast.error(
        error.code === "CF_ZONE"
          ? i18n.t("apps:domains.tunnel.noZone")
          : cloudflareMessage(error)
      )
    },
    // A failure can leave a publication to retry: show it.
    onSettled: () =>
      Promise.all([
        refreshApp(qc, appId),
        qc.invalidateQueries({ queryKey: ["cloudflare", org] }),
      ]),
  })
}

export function usePublishTunnel(org: string, appId: string) {
  return useTunnelMutation(
    org,
    appId,
    (base, change) =>
      apiFetch<{ live: boolean }>(base, {
        method: "POST",
        body: { ...change, appId },
      }),
    ({ live }) =>
      toast.success(
        i18n.t("apps:domains.tunnel." + (live ? "published" : "publishedSoon")),
        {
          description: i18n.t("apps:domains.tunnel.dnsCache"),
          duration: 10_000,
        }
      )
  )
}

export function useUnpublishTunnel(org: string, appId: string) {
  return useTunnelMutation(
    org,
    appId,
    (base, { hostname, removeCdn }) =>
      apiFetch(
        `${base}/${encodeURIComponent(hostname)}${removeCdn ? "?remove_cdn=true" : ""}`,
        { method: "DELETE" }
      ),
    () => toast.success(i18n.t("apps:domains.tunnel.removed"))
  )
}

/** Say what happened at Cloudflare, or the usual message when nothing did. */
function notifyDomainDns(dns: DomainDnsResult | undefined, usual: string) {
  if (dns === "created") toast.success(i18n.t("apps:toasts.domainDnsCreated"))
  else if (dns === "conflict")
    toast.warning(i18n.t("apps:toasts.domainDnsConflict"))
  else if (dns === "failed")
    toast.warning(i18n.t("apps:toasts.domainDnsFailed"))
  else toast.success(i18n.t("apps:toasts." + usual))
}

function notifyDomainError(error: ApiError, fallback: string) {
  if (error.code === "WILDCARD_ZONE_REQUIRED") {
    toast.error(i18n.t("apps:domains.wildcardZoneRequired"))
    return
  }
  if (error.code.startsWith("CF_")) {
    toast.error(cloudflareMessage(error))
    return
  }
  notifyMutationError(error, fallback)
}

// ---------------------------------------------------------------------------
// useCreateDomain — POST /apps/:id/domains
// ---------------------------------------------------------------------------

export function useCreateDomain(appId: string) {
  const qc = useQueryClient()

  return useMutation<Domain, ApiError, CreateDomainParams>({
    mutationFn: async (params) => {
      const data = await apiFetch<DomainResponse>(`/apps/${appId}/domains`, {
        method: "POST",
        body: { ...params, create_dns: true },
        headers: { "content-type": "application/json" },
      })
      notifyDomainDns(data.dns, "domainAddedVerify")
      return data.domain
    },
    onSettled: () => void refreshApp(qc, appId),
    onError: (error) => {
      notifyDomainError(error, i18n.t("apps:toasts.addDomainFailed"))
    },
  })
}

// Keep old hook name for backwards compat with existing domains.tsx
export const useAddDomain = useCreateDomain

// ---------------------------------------------------------------------------
// useDeleteDomain — DELETE /apps/:id/domains/:domainId
// ---------------------------------------------------------------------------

export function useDeleteDomain(appId: string) {
  const qc = useQueryClient()

  return useMutation<void, ApiError, { domainId: string; removeCdn?: boolean }>(
    {
      mutationFn: async ({ domainId, removeCdn }) => {
        await apiFetch<void>(
          `/apps/${appId}/domains/${domainId}${removeCdn ? "?remove_cdn=true" : ""}`,
          { method: "DELETE" }
        )
      },
      onSettled: () => void refreshApp(qc, appId),
      onError: (error) => {
        if (error.code.startsWith("CF_")) toast.error(cloudflareMessage(error))
        else
          notifyMutationError(error, i18n.t("apps:toasts.deleteDomainFailed"))
      },
    }
  )
}

// ---------------------------------------------------------------------------
// useSwitchTlsMode — POST /apps/:id/domains/:domainId/tls/mode
// ---------------------------------------------------------------------------

export function useSwitchTlsMode(appId: string) {
  const qc = useQueryClient()

  return useMutation<
    Domain,
    ApiError,
    {
      domainId: string
      tls_mode: TlsModeInput
      dns01_provider?: "cloudflare"
    }
  >({
    mutationFn: async ({ domainId, ...body }) => {
      const data = await apiFetch<DomainResponse>(
        `/apps/${appId}/domains/${domainId}/tls/mode`,
        {
          method: "POST",
          body,
          headers: { "content-type": "application/json" },
        }
      )
      return data.domain
    },
    onSuccess: () => {
      toast.success(i18n.t("apps:toasts.tlsModeUpdated"))
      void qc.invalidateQueries({ queryKey: domainsQueryKey(appId) })
    },
    onError: (error) => {
      notifyDomainError(error, i18n.t("apps:toasts.switchTlsFailed"))
    },
  })
}

// ---------------------------------------------------------------------------
// useRetryVerification — enqueues domain.verify via recheck
// ---------------------------------------------------------------------------

export function useRetryVerification(appId: string) {
  const qc = useQueryClient()

  return useMutation<Domain, ApiError, { domainId: string }>({
    mutationFn: async ({ domainId }) => {
      const data = await apiFetch<DomainResponse>(
        `/apps/${appId}/domains/${domainId}/recheck`,
        {
          method: "POST",
          body: { create_dns: true },
          headers: { "content-type": "application/json" },
        }
      )
      notifyDomainDns(data.dns, "verificationRequeued")
      return data.domain
    },
    onSuccess: (updatedDomain) => {
      qc.setQueryData<Array<Domain>>(domainsQueryKey(appId), (prev) => {
        if (!prev) return prev
        return prev.map((d) => (d.id === updatedDomain.id ? updatedDomain : d))
      })
    },
    onError: (error) => {
      toast.error(error.message)
    },
  })
}

// Keep old hook name for backwards compat
export const useRecheckDomain = useRetryVerification
