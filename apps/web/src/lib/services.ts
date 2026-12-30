// SPDX-License-Identifier: AGPL-3.0-only
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"
import { apiFetch } from "./api"
import i18n from "./i18n"
import type {
  CreateServiceFromTemplateBody,
  ServiceUpdatePreview,
  ServiceDetail as SharedServiceDetail,
  ServiceSummary as SharedServiceSummary,
} from "@ploydok/shared"

type ServicePublicUrl = { publicUrl: string | null }

export type ServiceSummary = SharedServiceSummary & ServicePublicUrl
export type ServiceDetail = SharedServiceDetail & ServicePublicUrl
export type { ServiceStatus } from "@ploydok/shared"

export const servicesKeys = {
  all: ["services"] as const,
  list: (projectId?: string) =>
    ["services", "list", projectId ?? "all"] as const,
  detail: (id: string) => ["services", "detail", id] as const,
  update: (id: string) => ["services", "update", id] as const,
}

// Installation and deletion finish in a worker: read again until they settle.
const settling = (status: string | null | undefined) =>
  status === "pending" || status === "created" || status === "deleting"
const SETTLING_POLL_MS = 2_000

export function useServices(projectId?: string, enabled = true) {
  return useQuery({
    queryKey: servicesKeys.list(projectId),
    enabled,
    queryFn: async () => {
      const url = projectId ? `/services?projectId=${projectId}` : "/services"
      const res = await apiFetch<{ services: Array<ServiceSummary> }>(url)
      return res.services
    },
    refetchInterval: ({ state }) =>
      state.data?.some((service) => settling(service.status))
        ? SETTLING_POLL_MS
        : false,
  })
}

export function useService(id: string | undefined) {
  return useQuery({
    queryKey: servicesKeys.detail(id ?? ""),
    queryFn: async () => {
      const res = await apiFetch<{ service: ServiceDetail }>(`/services/${id}`)
      return res.service
    },
    enabled: Boolean(id),
    refetchInterval: ({ state }) =>
      settling(state.data?.status) ? SETTLING_POLL_MS : false,
  })
}

/** The values stay with the caller: they never enter the query cache. */
export function useRevealServiceSecrets(id: string) {
  return useMutation({
    gcTime: 0,
    mutationFn: async () => {
      const res = await apiFetch<{ secrets: Record<string, string> }>(
        `/services/${id}/secrets/reveal`,
        { method: "POST" }
      )
      return res.secrets
    },
    onError: () => toast.error(i18n.t("services:revealFailed")),
  })
}

export function useInstallService() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (body: CreateServiceFromTemplateBody) => {
      return apiFetch<{ service: ServiceSummary }>("/services/from-template", {
        method: "POST",
        body,
        headers: { "content-type": "application/json" },
      })
    },
    onSuccess: (_, vars) => {
      qc.invalidateQueries({ queryKey: servicesKeys.list(vars.projectId) })
      qc.invalidateQueries({ queryKey: ["application-projects"] })
      toast.success(i18n.t("services:toasts.installStarted"))
    },
    onError: (err: Error) => {
      toast.error(err.message)
    },
  })
}

function useServiceAction(action: "start" | "stop", successMessage: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (id: string) => {
      return apiFetch<{ ok: boolean }>(`/services/${id}/${action}`, {
        method: "POST",
      })
    },
    onSuccess: (_data, id) => {
      qc.invalidateQueries({ queryKey: servicesKeys.detail(id) })
      qc.invalidateQueries({ queryKey: servicesKeys.all })
      toast.success(successMessage)
    },
    onError: (err: Error) => {
      toast.error(err.message)
    },
  })
}

export function useStartService() {
  return useServiceAction("start", i18n.t("services:toasts.started"))
}

export function useStopService() {
  return useServiceAction("stop", i18n.t("services:toasts.stopped"))
}

export function useServiceUpdate(id: string) {
  return useQuery({
    queryKey: servicesKeys.update(id),
    staleTime: 10 * 60_000,
    queryFn: async () => {
      const res = await apiFetch<{ update: ServiceUpdatePreview }>(
        `/services/${id}/update`
      )
      return res.update
    },
  })
}

export function useUpdateService(id: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: () =>
      apiFetch<{ ok: boolean }>(`/services/${id}/update`, { method: "POST" }),
    onSuccess: () => {
      toast.success(i18n.t("services:toasts.updated"))
    },
    // A failed update can also change the state: the old version restarts.
    onSettled: () => qc.invalidateQueries({ queryKey: servicesKeys.all }),
  })
}

export function useDeleteService() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async ({ id, name }: { id: string; name: string }) => {
      return apiFetch<{ ok: boolean }>(`/services/${id}`, {
        method: "DELETE",
        body: { confirm: `delete ${name}` },
        headers: { "content-type": "application/json" },
      })
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: servicesKeys.all })
      toast.success(i18n.t("services:toasts.deleted"))
    },
    onError: (err: Error) => {
      qc.invalidateQueries({ queryKey: servicesKeys.all })
      toast.error(err.message)
    },
  })
}
