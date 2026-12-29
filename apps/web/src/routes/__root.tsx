// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import {
  HeadContent,
  Scripts,
  createRootRoute,
  useRouter,
  useRouterState,
} from "@tanstack/react-router"
import {
  QueryClientProvider,
  useQueryClient,
} from "@tanstack/react-query"
import { Toaster } from "sonner"

import appCss from "@workspace/ui/globals.css?url"
import { I18nextProvider } from "react-i18next"
import { ApiErrorState } from "../components/errors/ApiErrorState"
import { NotFoundState } from "../components/errors/NotFoundState"
import { NavigationProgress } from "../components/layout/NavigationProgress"
import {
  clearBackendUnavailable,
  useBackendUnavailable,
} from "../lib/backend-status"
import {
  ApiError,
  BackendUnavailableError,
  apiFetch,
  invalidateGetCache,
  setAuthCallbacks,
} from "../lib/api"
import { apiBaseUrl } from "../lib/api/base"
import { getQueryClient } from "../lib/query-client"
import { broadcastAuthEvent, subscribeAuthEvents } from "../lib/api/broadcast"
import { startProactiveRefresh } from "../lib/api/scheduler"
import i18n, { getRequestI18n } from "../lib/i18n"
import { ensureDefaultLocaleSelected } from "../lib/i18n/locale-store"
import { resolveRequestLocale } from "../lib/i18n/resolve-locale"
import { createPageHead, formatPageTitle } from "../lib/page-metadata"
import type { ErrorComponentProps } from "@tanstack/react-router"

// A tab left open across a rollout can still import the previous route files.
// Check the running bundle only after a route actually fails to render. A
// speculative hover must never discard form input or cause a full navigation.
function RouteAssetError(): React.JSX.Element {
  const [checking, setChecking] = React.useState(true)
  React.useEffect(() => {
    const navigation = performance.getEntriesByType("navigation").at(0) as
      | PerformanceNavigationTiming
      | undefined
    const bundle = new URL(import.meta.url)
    if (
      !navigation ||
      navigation.type === "reload" ||
      bundle.origin !== location.origin ||
      !bundle.pathname.startsWith("/assets/")
    ) {
      setChecking(false)
      return
    }

    const controller = new AbortController()
    const { signal } = controller
    const href = location.href
    void fetch(bundle, { method: "HEAD", cache: "no-store", signal })
      .then(({ status }) => {
        if (signal.aborted) return
        if ((status === 404 || status === 410) && href === location.href) {
          location.reload()
          return
        }
        setChecking(false)
      })
      .catch(() => {
        if (!signal.aborted) setChecking(false)
      })
    return () => controller.abort()
  }, [])

  return checking ? (
    <p role="status">{i18n.t("common:loading")}</p>
  ) : (
    <ApiErrorState
      code="ROUTE_ASSET_UNAVAILABLE"
      onRetry={() => location.reload()}
    />
  )
}

function RootErrorComponent({
  error,
}: ErrorComponentProps): React.JSX.Element {
  const router = useRouter()
  const status =
    error instanceof Error && "status" in error
      ? (error as Error & { status?: number }).status
      : undefined
  const code =
    error instanceof Error && "code" in error
      ? (error as Error & { code?: string }).code
      : undefined
  const message = error instanceof Error ? error.message : String(error)
  const routeImportFailed =
    error instanceof TypeError &&
    /^(Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed)/.test(message)
  return (
    <div className="flex min-h-dvh items-center justify-center p-4 sm:p-8">
      {routeImportFailed ? (
        <RouteAssetError />
      ) : (
        <ApiErrorState
          code={code}
          status={status}
          requestId={
            error instanceof ApiError ? error.request?.requestId : undefined
          }
          onRetry={async () => {
            invalidateGetCache()
            await router.invalidate({ sync: true })
          }}
        />
      )}
    </div>
  )
}

export const Route = createRootRoute({
  beforeLoad: async () => {
    const locale = await resolveRequestLocale()
    const instance = getRequestI18n()
    if (instance.language !== locale) await instance.changeLanguage(locale)
    return { locale }
  },
  head: ({ matches }) => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      { name: "referrer", content: "no-referrer" },
      ...createPageHead("product")({ matches }).meta,
    ],
    // The self-hosted control plane must render without leaking page visits to
    // a third-party font CDN. The design system uses its local/system fallbacks.
    links: [
      { rel: "stylesheet", href: appCss },
      { rel: "icon", href: "/favicon.ico", type: "image/x-icon" },
      { rel: "apple-touch-icon", href: "/logo192.png" },
      { rel: "manifest", href: "/manifest.json" },
    ],
  }),
  shellComponent: RootDocument,
  errorComponent: RootErrorComponent,
  notFoundComponent: () => (
    <div className="flex min-h-dvh items-center justify-center p-4 sm:p-8">
      <NotFoundState />
    </div>
  ),
})

function BrandingInjector(): React.JSX.Element {
  const router = useRouter()
  const session = useRouterState({
    select: (state) => state.matches.find((match) => match.routeId === "/_authed")?.context.me,
  })
  const [brandName, setBrandName] = React.useState("Ploydok")
  const pageTitle = useRouterState({
    select: (state) => {
      for (const match of [...state.matches].reverse()) {
        const title = match.meta?.find(
          (meta) => typeof meta?.title === "string"
        )?.title
        if (typeof title === "string") return title
      }
      return formatPageTitle()
    },
  })

  React.useEffect(() => {
    const refreshMetadata = () => {
      void router.invalidate()
    }
    i18n.on("languageChanged", refreshMetadata)
    return () => {
      i18n.off("languageChanged", refreshMetadata)
    }
  }, [router])

  React.useEffect(() => {
    const suffix = formatPageTitle()
    document.title = pageTitle.endsWith(suffix)
      ? `${pageTitle.slice(0, -suffix.length)}${formatPageTitle(undefined, brandName)}`
      : pageTitle
  }, [pageTitle, brandName])

  React.useEffect(() => {
    if (window.location.pathname === "/openship-mock") return

    const loadBranding = async () => {
      try {
        const apiBase = apiBaseUrl()
        const user = session as { current_organization_slug?: string } | undefined
        if (!user?.current_organization_slug) return

        const brandingRes = await fetch(
          `${apiBase}/orgs/${user.current_organization_slug}/branding`,
          { credentials: "include" }
        )
        if (!brandingRes.ok) return

        const data = (await brandingRes.json()) as { branding: any }
        const branding = data.branding

        if (!branding) return

        if (branding.app_name) {
          setBrandName(branding.app_name)
        }

        if (branding.favicon_url) {
          const link =
            document.querySelector('link[rel="icon"]') ||
            document.createElement("link")
          link.setAttribute("rel", "icon")
          link.setAttribute("href", branding.favicon_url)
          if (!document.querySelector('link[rel="icon"]')) {
            document.head.appendChild(link)
          }
        }

        if (branding.primary_color) {
          const style = document.createElement("style")
          style.textContent = `:root { --primary: ${branding.primary_color}; }`
          document.head.appendChild(style)
        }
      } catch {
        // Silent fail if branding fetch fails
      }
    }

    loadBranding()
  }, [session])

  return <></>
}

// AuthSyncProvider wires together three pieces of the refresh-token machinery:
//   1. cross-tab events: when this tab refreshes, peers invalidate their cache;
//      when this tab is logged out (refresh expired), peers hard-redirect.
//   2. proactive refresh: the scheduler fires ~60s before access expires.
//   3. centralized callback registry inside lib/api so refreshSession can
//      notify both layers at once.
// Mounted once at the root inside QueryClientProvider; SSR no-ops via guards.
function AuthSyncProvider({
  children,
}: {
  children: React.ReactNode
}): React.JSX.Element {
  const qc = useQueryClient()

  React.useEffect(() => {
    const unsubBroadcast = subscribeAuthEvents({
      onTokenRefreshed: () => {
        // A peer tab refreshed. The browser cookie store already has the new
        // tokens. Drop our cached /me so the next read picks them up.
        invalidateGetCache()
        void qc.invalidateQueries({
          queryKey: ["me"],
          refetchType: document.hidden ? "none" : "active",
        })
      },
      onLoggedOut: () => {
        // Hard navigate so the React tree, queries and module state all reset.
        window.location.href = "/login"
      },
    })
    const scheduler = startProactiveRefresh()
    setAuthCallbacks({
      onTokenRefreshed: () => broadcastAuthEvent({ type: "token_refreshed" }),
      onLoggedOut: () => broadcastAuthEvent({ type: "logged_out" }),
      onAccessExpiryUpdate: () => scheduler.reschedule(),
    })
    return () => {
      unsubBroadcast()
      scheduler.stop()
      setAuthCallbacks({})
    }
  }, [qc])

  // When the tab becomes visible again after a long idle, browsers may have
  // throttled timers and dropped the SSE connection. refetchOnWindowFocus
  // covers `focus` events, but a tab can become visible without firing one
  // (e.g. switching back from another tab in the same window). Invalidate
  // every critical query on visibilitychange so apps grid, monitoring and
  // /me catch up to any state mutated while we were away.
  React.useEffect(() => {
    if (typeof document === "undefined") return
    const onVisibility = () => {
      if (document.visibilityState !== "visible") return
      invalidateGetCache()
      void qc.invalidateQueries({
        predicate: (query) => query.meta?.["critical"] === true,
      })
    }
    document.addEventListener("visibilitychange", onVisibility)
    return () => document.removeEventListener("visibilitychange", onVisibility)
  }, [qc])

  return <>{children}</>
}

function BackendUnavailableGate({
  children,
}: {
  children: React.ReactNode
}): React.JSX.Element {
  const backendUnavailable = useBackendUnavailable()
  const queryClient = useQueryClient()
  const router = useRouter()

  const handleRetry = React.useCallback(async () => {
    // The failed page is unmounted. Refresh only failed critical requests,
    // including inactive ones, before allowing the route to render again.
    invalidateGetCache()
    const health = await apiFetch<{ ok: boolean }>("/health")
    if (!health.ok) throw new BackendUnavailableError()
    try {
      await queryClient.refetchQueries(
        {
          type: "all",
          predicate: (query) =>
            query.meta?.critical === true &&
            query.state.error instanceof BackendUnavailableError,
        },
        { throwOnError: true }
      )
    } catch (error) {
      // Route guards own sign-in redirects and authorization failures.
      if (!(error instanceof ApiError) || error.status >= 500) throw error
    }
    await router.invalidate({ sync: true })
    clearBackendUnavailable()
  }, [queryClient, router])

  if (backendUnavailable.active) {
    return (
      <div className="flex min-h-dvh items-center justify-center p-4 sm:p-8">
        <ApiErrorState
          code="BACKEND_UNAVAILABLE"
          status={503}
          onRetry={handleRetry}
        />
      </div>
    )
  }

  return <>{children}</>
}

function RootDocument({
  children,
}: {
  children: React.ReactNode
}): React.JSX.Element {
  const [queryClient] = React.useState(getQueryClient)
  const instance = getRequestI18n()
  React.useEffect(() => {
    ensureDefaultLocaleSelected()
  }, [])

  return (
    <html lang={instance.language} className="h-full antialiased" suppressHydrationWarning>
      <head>
        <HeadContent />
        {/* Default light; cookie overrides (light|dark|system) */}
        <script
          dangerouslySetInnerHTML={{
            __html: `(function(){var m=document.cookie.match(/(?:^|; )ploydok-theme=([^;]+)/);var v=m?decodeURIComponent(m[1]):'light';var dark=v==='dark'||(v==='system'&&window.matchMedia('(prefers-color-scheme: dark)').matches);document.documentElement.classList.toggle('dark',dark);document.documentElement.style.colorScheme=dark?'dark':'light';})();`,
          }}
        />
      </head>
      <body className="min-h-dvh bg-background font-sans text-foreground antialiased">
        <I18nextProvider i18n={instance}>
          <QueryClientProvider client={queryClient}>
            <BrandingInjector />
            <AuthSyncProvider>
              <BackendUnavailableGate>{children}</BackendUnavailableGate>
              <NavigationProgress />
              <Toaster
                position="top-right"
                theme="system"
                visibleToasts={1}
                offset={{ top: "4rem", right: "1rem" }}
                mobileOffset={{ top: "calc(4rem + env(safe-area-inset-top))" }}
              />
            </AuthSyncProvider>
          </QueryClientProvider>
        </I18nextProvider>
        <Scripts />
      </body>
    </html>
  )
}
