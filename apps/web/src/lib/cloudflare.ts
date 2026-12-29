// SPDX-License-Identifier: AGPL-3.0-only
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"
import { ApiError, apiFetch } from "./api"
import i18n from "./i18n"
import type {
  CloudflareDnsRecord,
  CloudflareTunnelList,
  CloudflareWorkspace,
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
  return i18n.t(i18n.exists(id) ? id : "cloudflare:errors.CF_UNAVAILABLE")
}

export function useCloudflareConnection(org: string, enabled = true) {
  return useQuery({
    queryKey: [...key(org), "connection"],
    queryFn: () =>
      apiFetch<Omit<CloudflareWorkspace, "zones">>(base(org) + "/connection"),
    enabled: !!org && enabled,
    retry: false,
    staleTime: 30_000,
  })
}

export function useZones(org: string, enabled: boolean) {
  return useQuery({
    queryKey: [...key(org), "zones"],
    queryFn: async () =>
      (await apiFetch<Pick<CloudflareWorkspace, "zones">>(base(org) + "/zones"))
        .zones,
    enabled: !!org && enabled,
    retry: false,
    staleTime: 60_000,
  })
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
      if (input.path === "/connection")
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
