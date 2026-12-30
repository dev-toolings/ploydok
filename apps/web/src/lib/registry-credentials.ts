// SPDX-License-Identifier: AGPL-3.0-only
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"
import { apiFetch } from "./api"
import i18n from "./i18n"
import type { ApiError } from "./api"

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface RegistryCredential {
  id: string
  label: string
  registryHost: string
  username: string
  createdAt?: string
}

interface ListResponse {
  credentials: Array<RegistryCredential>
}

export interface CreateRegistryCredentialPayload {
  label: string
  registryHost: string
  username: string
  password: string
}

interface CreateResponse {
  id: string
  label: string
  registryHost: string
  username: string
  /** False when the registry could not confirm the login. */
  verified: boolean
}

// ---------------------------------------------------------------------------
// Hooks
// ---------------------------------------------------------------------------

export function useRegistryCredentials() {
  return useQuery<Array<RegistryCredential>, ApiError>({
    queryKey: ["registry", "credentials"],
    queryFn: async () => {
      const res = await apiFetch<ListResponse>("/registry/credentials")
      return res.credentials
    },
    staleTime: 30_000,
  })
}

export function useCreateRegistryCredential() {
  const qc = useQueryClient()
  return useMutation<CreateResponse, ApiError, CreateRegistryCredentialPayload>(
    {
      mutationFn: (payload) =>
        apiFetch<CreateResponse>("/registry/credentials", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: payload,
        }),
      // Errors are shown inside the dialog that submits this mutation.
      onSuccess: async ({ verified }) => {
        if (verified) toast.success(i18n.t("settings:registry.saved"))
        else toast.warning(i18n.t("settings:registry.savedUnverified"))
        await qc.invalidateQueries({ queryKey: ["registry", "credentials"] })
      },
    }
  )
}

export type RegistryTestResult =
  "accepted" | "rejected" | "not_required" | "unreachable"

/** The password is omitted to keep the stored one. */
export type UpdateRegistryCredentialPayload = { id: string } & Partial<
  CreateRegistryCredentialPayload
>

export function useUpdateRegistryCredential() {
  const qc = useQueryClient()
  return useMutation<
    { id: string; verified: boolean | null },
    ApiError,
    UpdateRegistryCredentialPayload
  >({
    mutationFn: ({ id, ...body }) =>
      apiFetch<{ id: string; verified: boolean | null }>(
        `/registry/credentials/${id}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body,
        }
      ),
    // Errors are shown inside the dialog that submits this mutation.
    onSuccess: async ({ verified }) => {
      if (verified === false) {
        toast.warning(i18n.t("settings:registry.savedUnverified"))
      } else toast.success(i18n.t("settings:registry.saved"))
      await qc.invalidateQueries({ queryKey: ["registry", "credentials"] })
    },
  })
}

export function useTestRegistryCredential() {
  return useMutation<{ result: RegistryTestResult }, ApiError, string>({
    mutationFn: (id) =>
      apiFetch<{ result: RegistryTestResult }>(
        `/registry/credentials/${id}/test`,
        { method: "POST" }
      ),
    onError: (err) => {
      toast.error(err.message)
    },
  })
}

export function useDeleteRegistryCredential() {
  const qc = useQueryClient()
  return useMutation<{ ok: true }, ApiError, string>({
    mutationFn: (id) =>
      apiFetch<{ ok: true }>(`/registry/credentials/${id}`, {
        method: "DELETE",
      }),
    onSuccess: () => {
      toast.success(i18n.t("settings:registry.deleted"))
      void qc.invalidateQueries({ queryKey: ["registry", "credentials"] })
    },
    onError: (err) => {
      toast.error(err.message)
    },
  })
}
