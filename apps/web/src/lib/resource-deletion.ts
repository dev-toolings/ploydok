// SPDX-License-Identifier: AGPL-3.0-only
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { apiFetch, invalidateGetCache } from "./api"
import {
  markAppDeletingInListCaches,
  useTrackAppDelete,
} from "./apps-mutations"
import { databaseKeys } from "./databases"
import { servicesKeys } from "./services"
import type { ResourceRef } from "./application-projects"

export interface NamedResource extends ResourceRef {
  name: string
}

export interface DeletionFailure {
  resource: NamedResource
  message: string
}

/**
 * Deletes one resource at a time through the same routes as the single
 * delete buttons. A refusal does not stop the others: it is returned so the
 * caller can show it and retry only what is left.
 */
export function useDeleteResources() {
  const qc = useQueryClient()
  const trackAppDelete = useTrackAppDelete()
  return useMutation({
    mutationFn: async (resources: Array<NamedResource>) => {
      const failures: Array<DeletionFailure> = []
      for (const resource of resources) {
        const { type, id, name } = resource
        try {
          if (type === "app") {
            const { jobId } = await apiFetch<{ jobId: string }>(`/apps/${id}`, {
              method: "DELETE",
            })
            markAppDeletingInListCaches(qc, id)
            trackAppDelete(id, jobId)
          } else {
            await apiFetch(`/${type}s/${id}`, {
              method: "DELETE",
              body: { confirm: `delete ${name}` },
            })
          }
        } catch (error) {
          failures.push({
            resource,
            message: error instanceof Error ? error.message : String(error),
          })
        }
      }
      return failures
    },
    onSettled: () => {
      invalidateGetCache()
      for (const queryKey of [
        ["apps"],
        databaseKeys.all,
        servicesKeys.all,
        ["application-projects"],
      ])
        void qc.invalidateQueries({ queryKey })
    },
  })
}
