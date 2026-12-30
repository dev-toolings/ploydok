// SPDX-License-Identifier: AGPL-3.0-only
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"
import { apiFetch } from "./api"
import i18n from "./i18n"
import type { GitHubSourceStatus } from "@ploydok/shared"

const sourceKey = (appId: string) => ["apps", appId, "github"]

/** Repository access and webhook deliveries, as GitHub reports them. */
export function useGitHubSource(appId: string, enabled: boolean) {
  return useQuery({
    queryKey: sourceKey(appId),
    queryFn: () => apiFetch<GitHubSourceStatus>(`/apps/${appId}/github`),
    enabled,
    staleTime: 30_000,
    retry: false,
  })
}

export function useRedeliverGitHubWebhook(appId: string) {
  const client = useQueryClient()
  return useMutation({
    mutationFn: (deliveryId: string) =>
      apiFetch(`/apps/${appId}/github/deliveries/${deliveryId}/redeliver`, {
        method: "POST",
      }),
    onSuccess: () => {
      toast.success(i18n.t("apps:github.redelivered"))
      return client.invalidateQueries({ queryKey: sourceKey(appId) })
    },
    onError: () => toast.error(i18n.t("apps:github.redeliverFailed")),
  })
}
