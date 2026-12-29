// SPDX-License-Identifier: AGPL-3.0-only
import { createRouter as createTanStackRouter } from "@tanstack/react-router"
import { routeTree } from "./routeTree.gen"

export function getRouter() {
  const router = createTanStackRouter({
    routeTree,
    // On the server each failed match renders its own error component.
    // React's parent boundary only catches errors after hydration.
    defaultErrorComponent: routeTree.options.errorComponent || undefined,

    scrollRestoration: true,
    defaultPreload: "intent",
    defaultPreloadStaleTime: 15_000,
  })

  return router
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof getRouter>
  }
}
