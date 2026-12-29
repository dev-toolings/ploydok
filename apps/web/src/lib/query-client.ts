// SPDX-License-Identifier: AGPL-3.0-only
import { QueryCache, QueryClient } from "@tanstack/react-query"
import { toast } from "sonner"
import { BackendUnavailableError, invalidateGetCache } from "./api"
import { setBackendUnavailable } from "./backend-status"
import i18n from "./i18n"

function makeQueryClient(): QueryClient {
  const client = new QueryClient({
    queryCache: new QueryCache({
      onError: (error, query) => {
        if (typeof window === "undefined") return
        if (!(error instanceof BackendUnavailableError)) return
        if (query.meta?.["critical"] !== true) return
        // A background refresh must not unmount an already loaded application.
        // Initial loads, session guards and authorization errors keep their own paths.
        if (
          query.state.data !== undefined &&
          query.queryKey[0] === "apps" &&
          !Array.isArray(query.state.data)
        ) {
          toast.warning(i18n.t("errors:backendUnavailable"), {
            id: "app-refresh-unavailable",
            action: {
              label: i18n.t("common:retry"),
              onClick: () => {
                invalidateGetCache()
                void client.invalidateQueries({ queryKey: query.queryKey })
              },
            },
          })
          return
        }
        setBackendUnavailable()
      },
    }),
    defaultOptions: {
      queries: {
        staleTime: 30_000,
        refetchOnWindowFocus: false,
      },
    },
  })
  return client
}

let browserQueryClient: QueryClient | undefined

// A module-level client on the server would share cached responses between
// SSR requests, and therefore between users.
export function getQueryClient(): QueryClient {
  if (typeof window === "undefined") return makeQueryClient()
  return (browserQueryClient ??= makeQueryClient())
}
