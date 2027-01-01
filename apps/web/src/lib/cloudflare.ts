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
export const cloudflareTabs = ["applications", "tunnels", "dns"] as const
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

type TunnelRow = CloudflareTunnelList["tunnels"][number]
type DeletingToast = {
  toastId: string
  settled: boolean
  org: string
  accountId: string
  tunnelId: string
}

const deletingTunnelToasts = new Map<string, DeletingToast>()
const installingTunnelToasts = new Map<string, DeletingToast>()
const inflightCreates = new Map<string, Map<string, TunnelRow>>()
const inflightDeletes = new Map<string, Set<string>>()

function tunnelScope(org: string, accountId: string) {
  return org + ":" + accountId
}

function deletingToastKey(org: string, accountId: string, id: string) {
  return org + ":" + accountId + ":" + id
}

function mutationAccountId(input: Mutation): string | undefined {
  return (
    input.accountId ||
    (input.body as { accountId?: string } | undefined)?.accountId
  )
}

function dropInflightCreate(org: string, accountId: string, tempId: string) {
  const scope = tunnelScope(org, accountId)
  const creates = inflightCreates.get(scope)
  if (!creates) return
  creates.delete(tempId)
  if (!creates.size) inflightCreates.delete(scope)
}

function dropInflightDelete(org: string, accountId: string, id: string) {
  const scope = tunnelScope(org, accountId)
  const deletes = inflightDeletes.get(scope)
  if (!deletes) return
  deletes.delete(id)
  if (!deletes.size) inflightDeletes.delete(scope)
}

function mergeInflightTunnels(
  org: string,
  accountId: string,
  list: CloudflareTunnelList
): CloudflareTunnelList {
  const scope = tunnelScope(org, accountId)
  const creates = inflightCreates.get(scope)
  const deletes = inflightDeletes.get(scope)
  let tunnels = list.tunnels
  if (creates?.size) {
    const ids = new Set(tunnels.map((tunnel) => tunnel.id))
    const extra = [...creates.values()].filter((tunnel) => !ids.has(tunnel.id))
    if (extra.length) tunnels = [...tunnels, ...extra]
  }
  if (deletes?.size) {
    tunnels = tunnels.map((tunnel) =>
      deletes.has(tunnel.id)
        ? { ...tunnel, deleting: true, serviceStatus: "deleting" }
        : tunnel
    )
  }
  return tunnels === list.tunnels ? list : { ...list, tunnels }
}

function settleDeletingToasts(
  org: string,
  accountId: string,
  tunnels: CloudflareTunnelList["tunnels"]
) {
  if (!deletingTunnelToasts.size) return
  const byId = new Map(tunnels.map((tunnel) => [tunnel.id, tunnel]))
  for (const [toastKey, entry] of deletingTunnelToasts) {
    if (entry.org !== org || entry.accountId !== accountId) continue
    const current = byId.get(entry.tunnelId)
    if (!current) {
      deletingTunnelToasts.delete(toastKey)
      dropInflightDelete(org, accountId, entry.tunnelId)
      toast.success(i18n.t("cloudflare:tunnelDeleted"), { id: entry.toastId })
    } else if (entry.settled && !current.deleting) {
      deletingTunnelToasts.delete(toastKey)
      dropInflightDelete(org, accountId, entry.tunnelId)
      toast.error(i18n.t("cloudflare:errors.CF_UNAVAILABLE"), {
        id: entry.toastId,
      })
    }
  }
}

function settleInstallingToasts(
  org: string,
  accountId: string,
  tunnels: CloudflareTunnelList["tunnels"]
) {
  if (!installingTunnelToasts.size) return
  const byId = new Map(tunnels.map((tunnel) => [tunnel.id, tunnel]))
  for (const [toastKey, entry] of installingTunnelToasts) {
    if (entry.org !== org || entry.accountId !== accountId) continue
    const current = byId.get(entry.tunnelId)
    if (!current) {
      installingTunnelToasts.delete(toastKey)
      continue
    }
    if (current.serviceId) {
      installingTunnelToasts.delete(toastKey)
      toast.success(i18n.t("cloudflare:connectorInstalled"), {
        id: entry.toastId,
      })
    } else if (current.installError) {
      installingTunnelToasts.delete(toastKey)
      toast.error(i18n.t("cloudflare:installFailed"), { id: entry.toastId })
    }
  }
}

function watchInstallingTunnel(toastKey: string) {
  const deadline = Date.now() + 60_000
  const tick = () => {
    const entry = installingTunnelToasts.get(toastKey)
    if (!entry) return
    void apiFetch<CloudflareTunnelList>(
      base(entry.org) + "/tunnels?accountId=" + entry.accountId
    )
      .then((list) => {
        if (!installingTunnelToasts.has(toastKey)) return
        settleInstallingToasts(entry.org, entry.accountId, list.tunnels)
      })
      .catch(() => undefined)
      .finally(() => {
        if (!installingTunnelToasts.has(toastKey)) return
        if (Date.now() >= deadline) return
        setTimeout(tick, 2_500)
      })
  }
  setTimeout(tick, 2_500)
}

function watchDeletingTunnel(toastKey: string) {
  const deadline = Date.now() + 60_000
  const tick = () => {
    const entry = deletingTunnelToasts.get(toastKey)
    if (!entry) return
    void apiFetch<CloudflareTunnelList>(
      base(entry.org) + "/tunnels?accountId=" + entry.accountId
    )
      .then((list) => {
        if (!deletingTunnelToasts.has(toastKey)) return
        settleDeletingToasts(entry.org, entry.accountId, list.tunnels)
      })
      .catch(() => undefined)
      .finally(() => {
        if (!deletingTunnelToasts.has(toastKey)) return
        if (Date.now() >= deadline) return
        setTimeout(tick, 2_500)
      })
  }
  setTimeout(tick, 2_500)
}

export function useTunnels(org: string, accountId: string) {
  const qc = useQueryClient()
  const queryKey = [...key(org), "tunnels", accountId] as const
  const query = useQuery({
    queryKey,
    queryFn: async () => {
      const list = await apiFetch<CloudflareTunnelList>(
        base(org) + "/tunnels?accountId=" + accountId
      )
      settleDeletingToasts(org, accountId, list.tunnels)
      settleInstallingToasts(org, accountId, list.tunnels)
      return mergeInflightTunnels(org, accountId, list)
    },
    enabled: !!accountId,
    staleTime: 15_000,
    refetchInterval: (q) =>
      q.state.data?.tunnels.some(
        (tunnel) =>
          !tunnel.creating &&
          (tunnel.deleting || tunnel.serviceStatus === "pending")
      )
        ? 2_000
        : 30_000,
    retry: false,
  })
  const refresh = async () => {
    if (!accountId) return
    const fresh = await apiFetch<CloudflareTunnelList>(
      base(org) + "/tunnels?accountId=" + accountId + "&refresh=1"
    )
    settleDeletingToasts(org, accountId, fresh.tunnels)
    settleInstallingToasts(org, accountId, fresh.tunnels)
    qc.setQueryData(queryKey, mergeInflightTunnels(org, accountId, fresh))
  }
  return { ...query, refresh }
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
  accountId?: string
}
function tunnelQueries(org: string, accountId?: string) {
  return accountId
    ? { queryKey: [...key(org), "tunnels", accountId] }
    : { queryKey: [...key(org), "tunnels"] }
}

function patchTunnelLists(
  qc: ReturnType<typeof useQueryClient>,
  org: string,
  accountId: string,
  patch: (list: CloudflareTunnelList) => CloudflareTunnelList
) {
  qc.setQueriesData<CloudflareTunnelList>(
    tunnelQueries(org, accountId),
    (list) => (list ? patch(list) : list)
  )
}

export function useCloudflareAction<T = { warning?: string }>(org: string) {
  const qc = useQueryClient()
  return useMutation({
    gcTime: 0,
    mutationFn: ({ path, method, body }: Mutation) =>
      apiFetch<T>(base(org) + path, { method, ...(body ? { body } : {}) }),
    onMutate: async (input) => {
      if (input.method === "POST" && input.path === "/tunnels") {
        const name =
          input.body && "name" in input.body ? String(input.body.name) : ""
        const install =
          input.body && "install" in input.body
            ? Boolean(input.body.install)
            : false
        const accountId = mutationAccountId(input)
        if (!name || !accountId) return
        await qc.cancelQueries(tunnelQueries(org, accountId))
        const previous = qc.getQueriesData<CloudflareTunnelList>(
          tunnelQueries(org, accountId)
        )
        const tempId = "pending:" + crypto.randomUUID()
        const toastId = "cf-tunnel-create:" + tempId
        const optimistic: TunnelRow = {
          id: tempId,
          name,
          status: "unknown",
          replicas: 0,
          connections: 0,
          managed: true,
          serviceId: null,
          serviceStatus: install ? "pending" : null,
          creating: true,
          deleting: false,
          installError: null,
          routes: [],
          remoteRouteCount: 0,
        }
        const scope = tunnelScope(org, accountId)
        const creates = inflightCreates.get(scope) ?? new Map()
        creates.set(tempId, optimistic)
        inflightCreates.set(scope, creates)
        toast.loading(i18n.t("cloudflare:tunnelCreating", { name }), {
          id: toastId,
        })
        patchTunnelLists(qc, org, accountId, (list) => ({
          ...list,
          tunnels: [...list.tunnels, optimistic],
        }))
        return { previous, tempId, toastId, accountId }
      }
      if (input.method !== "DELETE" || !input.path.startsWith("/tunnels/"))
        return
      const id = input.path.slice("/tunnels/".length).split("/")[0]
      const accountId = mutationAccountId(input)
      if (!id || !accountId || input.path.includes("/routes/")) return
      await qc.cancelQueries(tunnelQueries(org, accountId))
      const previous = qc.getQueriesData<CloudflareTunnelList>(
        tunnelQueries(org, accountId)
      )
      const name =
        input.body && "confirm" in input.body ? String(input.body.confirm) : ""
      const toastId = "cf-tunnel-delete:" + id
      const scope = tunnelScope(org, accountId)
      const deletes = inflightDeletes.get(scope) ?? new Set()
      deletes.add(id)
      inflightDeletes.set(scope, deletes)
      deletingTunnelToasts.set(deletingToastKey(org, accountId, id), {
        toastId,
        settled: false,
        org,
        accountId,
        tunnelId: id,
      })
      toast.loading(i18n.t("cloudflare:tunnelDeleting", { name }), {
        id: toastId,
      })
      patchTunnelLists(qc, org, accountId, (list) => ({
        ...list,
        tunnels: list.tunnels.map((tunnel) =>
          tunnel.id === id
            ? { ...tunnel, deleting: true, serviceStatus: "deleting" }
            : tunnel
        ),
      }))
      return { previous, deletingId: id, toastId, accountId }
    },
    onSuccess: async (data, input, context) => {
      if (input.path === "/connection" && input.method === "POST") return
      if (input.path.startsWith("/connection"))
        qc.removeQueries({ queryKey: key(org), type: "inactive" })
      const tunnelWrite =
        input.path === "/tunnels" ||
        input.path.startsWith("/tunnels/") ||
        input.path === "/connectors"
      const accountId = context?.accountId ?? mutationAccountId(input)
      if (input.method === "POST" && input.path === "/tunnels") {
        const created = data as { id?: string }
        const name =
          input.body && "name" in input.body ? String(input.body.name) : ""
        const install =
          input.body && "install" in input.body
            ? Boolean(input.body.install)
            : false
        if (accountId && context?.tempId)
          dropInflightCreate(org, accountId, context.tempId)
        if (created.id && name && accountId) {
          if (install && context?.toastId) {
            toast.loading(i18n.t("cloudflare:connectorQueued"), {
              id: context.toastId,
            })
            const toastKey = deletingToastKey(org, accountId, created.id)
            installingTunnelToasts.set(toastKey, {
              toastId: context.toastId,
              settled: false,
              org,
              accountId,
              tunnelId: created.id,
            })
            watchInstallingTunnel(toastKey)
          }
          const next = {
            id: created.id,
            name,
            status: "inactive" as const,
            replicas: 0,
            connections: 0,
            managed: true,
            serviceId: null,
            serviceStatus: install ? "pending" : null,
            creating: false,
            deleting: false,
            installError: null,
            routes: [],
            remoteRouteCount: 0,
          }
          patchTunnelLists(qc, org, accountId, (list) => {
            const withoutTemp = context?.tempId
              ? list.tunnels.filter((tunnel) => tunnel.id !== context.tempId)
              : list.tunnels
            return withoutTemp.some((tunnel) => tunnel.id === created.id)
              ? { ...list, tunnels: withoutTemp }
              : { ...list, tunnels: [...withoutTemp, next] }
          })
        }
      }
      if (
        input.method === "DELETE" &&
        input.path.startsWith("/tunnels/") &&
        !input.path.includes("/routes/") &&
        context?.deletingId &&
        accountId
      ) {
        const toastKey = deletingToastKey(org, accountId, context.deletingId)
        const entry = deletingTunnelToasts.get(toastKey)
        if (entry) {
          entry.settled = true
          watchDeletingTunnel(toastKey)
        }
      }
      if (tunnelWrite) {
        void qc.invalidateQueries(tunnelQueries(org, accountId))
        void qc.invalidateQueries({ queryKey: ["services"] })
      } else {
        await qc.invalidateQueries({ queryKey: key(org) })
      }
      const toastOptions = context?.toastId
        ? { id: context.toastId }
        : undefined
      if (
        data &&
        typeof data === "object" &&
        "warning" in data &&
        data.warning
      ) {
        toast.warning(cloudflareMessage(data.warning), toastOptions)
      } else if (
        input.success &&
        !(
          input.method === "POST" &&
          input.path === "/tunnels" &&
          input.body &&
          "install" in input.body &&
          input.body.install
        )
      )
        toast.success(i18n.t("cloudflare:" + input.success), toastOptions)
    },
    onError: (error, input, context) => {
      const accountId = context?.accountId ?? mutationAccountId(input)
      if (context?.deletingId && accountId) {
        deletingTunnelToasts.delete(
          deletingToastKey(org, accountId, context.deletingId)
        )
        dropInflightDelete(org, accountId, context.deletingId)
      }
      if (context?.tempId && accountId)
        dropInflightCreate(org, accountId, context.tempId)
      if (context?.previous) {
        for (const [queryKey, data] of context.previous)
          qc.setQueryData(queryKey, data)
      }
      if (input.path.includes("/routes") || input.path.startsWith("/tunnels"))
        void qc.invalidateQueries(tunnelQueries(org, accountId))
      toast.error(
        cloudflareMessage(error),
        context?.toastId ? { id: context.toastId } : undefined
      )
    },
  })
}
