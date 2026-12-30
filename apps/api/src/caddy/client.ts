// SPDX-License-Identifier: AGPL-3.0-only
import { isDeepStrictEqual } from "node:util"
import { isPrivateSslipDomain } from "@ploydok/shared"
import { instanceDomainBase } from "../domains/app-domain"
import { domainCollisionCandidates } from "../domains/hostname"
import { env } from "../env"
import { childLogger } from "../logger"
import type {
  CaddyConfig,
  CaddyHandler,
  CaddyLayer4Route,
  CaddyLayer4Server,
  CaddyLiveRoute,
  CaddyMiddlewares,
  CaddyRoute,
  CaddyServer,
  CaddyTlsOptions,
  CaddyTlsPolicy,
} from "./types.js"
import {
  requestDefaultLogOutput,
  requestLogOutput,
  REQUEST_LOGGER,
  requestServerLogs,
  withRequestId,
} from "./access-logging"
import { applyCdnHandlers } from "./cdn.js"

function defaultCaddyAdminUrl(): string {
  return process.env["CADDY_ADMIN_URL"] ?? "http://127.0.0.1:2020"
}

const log = childLogger("caddy")

class CaddyConflictError extends Error {}

/**
 * Listener for Cloudflare tunnel connectors. No compose file publishes this
 * port, so only containers on a project network reach it. That is why it can
 * trust the forwarded headers of cloudflared: the app sees the public hostname,
 * https and the visitor address. It never asks for a certificate, because
 * Cloudflare terminates TLS.
 */
export const TUNNEL_PORT = 8088
const TUNNEL_SERVER = "ploydok_tunnels"
const TUNNEL_SERVER_PATH = `/config/apps/http/servers/${TUNNEL_SERVER}`
const tunnelRouteId = (appId: string) => `ploydok-${appId}-tunnels`
const tunnelServer: CaddyServer = {
  listen: [`:${TUNNEL_PORT}`],
  routes: [],
  automatic_https: { disable: true },
  trusted_proxies: {
    source: "static",
    ranges: ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "fc00::/7"],
  },
  client_ip_headers: ["Cf-Connecting-Ip"],
}

const usesCache = (route: CaddyRoute) =>
  JSON.stringify(route.handle ?? []).includes('"handler":"cache"')

export class CaddyClient {
  private readonly baseUrl: string
  private bootstrapL4InFlight: Promise<void> | null = null
  private ingressUpdate: Promise<void> = Promise.resolve()

  private serializeIngress(update: () => Promise<void>): Promise<void> {
    const result = this.ingressUpdate.then(update)
    this.ingressUpdate = result.catch(() => {})
    return result
  }

  constructor(baseUrl = defaultCaddyAdminUrl()) {
    // Remove trailing slash for consistent URL building
    this.baseUrl = baseUrl.replace(/\/$/, "")
  }

  /**
   * GET /config/ — returns the full Caddy runtime config.
   */
  async getConfig(): Promise<CaddyConfig> {
    const res = await fetch(`${this.baseUrl}/config/`)
    if (!res.ok) {
      throw new Error(
        `CaddyClient.getConfig failed: ${res.status} ${await res.text()}`
      )
    }
    // Caddy returns null when config is empty
    const body = (await res.json()) as CaddyConfig | null
    return body ?? {}
  }

  /**
   * The routes Caddy serves right now for these ids, with their tunnel copies.
   * Password hashes are masked: the caller shows the result to people.
   */
  async getLiveRoutes(routeIds: string[]): Promise<CaddyLiveRoute[]> {
    const res = await fetch(`${this.baseUrl}/config/apps/http/servers`, {
      signal: AbortSignal.timeout(3_000),
    })
    if (!res.ok) throw new Error(`Caddy servers read failed: ${res.status}`)
    const servers = (await res.json()) as Record<string, CaddyServer> | null
    const ids = new Set(
      routeIds.flatMap((id) => [`ploydok-${id}`, tunnelRouteId(id)])
    )
    return Object.entries(servers ?? {}).flatMap(([server, config]) =>
      (config.routes ?? [])
        .filter((route) => ids.has(route["@id"] ?? ""))
        .map((route) => ({
          server,
          listen: config.listen ?? [],
          route: JSON.parse(
            JSON.stringify(route, (key, value: unknown) =>
              key === "password" ? "[hidden]" : value
            )
          ) as CaddyRoute,
        }))
    )
  }

  /**
   * Forget the cached answers of these routes, on every hostname they serve.
   * The match is on part of the cache key: a longer hostname that contains
   * this one is emptied too, and simply fetched again.
   */
  async purgeCache(routeIds: string[]): Promise<void> {
    const hosts = (await this.getLiveRoutes(routeIds))
      .filter(({ route }) => usesCache(route))
      .flatMap(({ route }) => route.match?.flatMap((m) => m.host ?? []) ?? [])
    if (!hosts.length) return
    const res = await fetch(`${this.baseUrl}/souin-api/souin`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "origin",
        selectors: hosts.map((host) => host.replace(/^\*/, "")),
        purge: true,
      }),
      signal: AbortSignal.timeout(5_000),
    })
    if (!res.ok) throw new Error(`Caddy cache purge failed: ${res.status}`)
  }

  /** The purge endpoint, on the admin API only. Off unless configured. */
  private async ensureCachePurge(): Promise<void> {
    await this.retryOnConflict(async () => {
      if ((await this.getConfig()).apps?.cache) return
      await this.putOrFail(
        "/config/apps/cache",
        { api: { souin: { enable: true } } },
        "cache"
      )
    })
  }

  /**
   * What runs before the app answers, for a proxied and for a static app.
   * Order: rate_limit → ip_allowlist (subroute) → basicauth → extra handlers
   */
  private guardHandlers(middlewares?: CaddyMiddlewares): CaddyHandler[] {
    const handlers: CaddyHandler[] = []

    if (middlewares?.rateLimit && middlewares.rateLimit.rps > 0) {
      handlers.push({
        handler: "rate_limit",
        rate_limits: {
          default: {
            key: "{http.vars.client_ip}",
            window: "1s",
            max_events: middlewares.rateLimit.rps,
          },
        },
      })
    }

    if (middlewares?.ipAllowlist && middlewares.ipAllowlist.length > 0) {
      handlers.push({
        handler: "subroute",
        routes: [
          {
            match: [
              { not: [{ client_ip: { ranges: middlewares.ipAllowlist } }] },
            ],
            handle: [{ handler: "static_response", status_code: 403 }],
            terminal: true,
          },
        ],
      })
    }

    if (middlewares?.basicAuth) {
      handlers.push({
        handler: "authentication",
        providers: {
          http_basic: {
            accounts: [
              {
                username: middlewares.basicAuth.user,
                password: middlewares.basicAuth.pass_hash,
              },
            ],
          },
        },
      })
    }

    if (middlewares?.extraHandlers && middlewares.extraHandlers.length > 0) {
      handlers.push(...(middlewares.extraHandlers as CaddyHandler[]))
    }

    return handlers
  }

  /** Build the handler array for a route, middlewares before reverse_proxy. */
  buildHandlers(
    upstream: string,
    middlewares?: CaddyMiddlewares
  ): CaddyHandler[] {
    return [
      ...this.guardHandlers(middlewares),
      { handler: "reverse_proxy", upstreams: [{ dial: upstream }] },
    ]
  }

  async upsertRoute({
    host,
    upstream,
    appId,
    tls,
    middlewares,
    accessLogs = true,
  }: {
    host: string
    upstream: string
    appId: string
    tls?: CaddyTlsOptions
    middlewares?: CaddyMiddlewares
    accessLogs?: boolean
  }): Promise<void> {
    const routeId = `ploydok-${appId}`

    // Idempotent : garantit que la structure srv0 existe avant PATCH/POST.
    // Sans ça, Caddy renvoie "invalid traversal path" au premier upsert.
    await this.ensureBootstrap()

    // When DNS-01 is requested, register the TLS automation policy in Caddy
    // so the ACME client uses the DNS challenge for this hostname.
    if (tls?.mode === "dns01" && tls.provider) {
      await this.upsertDns01TlsPolicy(
        host,
        tls.provider,
        tls.providerConfig ?? {}
      )
    }

    const route: CaddyRoute = {
      "@id": routeId,
      match: [{ host: [host] }],
      handle: this.buildHandlers(upstream, middlewares),
      terminal: true,
    }
    const routeWithCdn = middlewares?.cdn
      ? applyCdnHandlers(middlewares.cdn, route)
      : route

    await this.putRouteFirst(
      accessLogs ? withRequestId(routeWithCdn) : routeWithCdn,
      "upsertRoute",
      accessLogs
    )
  }

  buildStaticHandlers(root: string, spaFallback: boolean): CaddyHandler[] {
    if (!spaFallback) {
      return [{ handler: "file_server", root }]
    }

    return [
      {
        handler: "subroute",
        routes: [
          {
            match: [
              {
                file: {
                  root,
                  try_files: ["{http.request.uri.path}", "/index.html"],
                },
              },
            ],
            handle: [
              {
                handler: "rewrite",
                uri: "{http.matchers.file.relative}",
              },
            ],
          },
          {
            handle: [{ handler: "file_server", root }],
          },
        ],
      },
    ]
  }

  async upsertStaticRoute({
    host,
    root,
    appId,
    spaFallback = true,
    tls,
    middlewares,
  }: {
    host: string
    root: string
    appId: string
    spaFallback?: boolean
    tls?: CaddyTlsOptions
    middlewares?: CaddyMiddlewares
  }): Promise<void> {
    const routeId = `ploydok-${appId}`

    await this.ensureBootstrap()
    if (tls?.mode === "dns01" && tls.provider) {
      await this.upsertDns01TlsPolicy(
        host,
        tls.provider,
        tls.providerConfig ?? {}
      )
    }

    const route: CaddyRoute = {
      "@id": routeId,
      match: [{ host: [host] }],
      handle: this.buildStaticHandlers(root, spaFallback),
      terminal: true,
    }
    const site = middlewares?.cdn
      ? applyCdnHandlers(middlewares.cdn, route, { staticRoot: root })
      : route

    await this.putRouteFirst(
      withRequestId({
        ...site,
        // The CDN puts its handlers first: the protection goes before them.
        handle: [...this.guardHandlers(middlewares), ...(site.handle ?? [])],
      }),
      "upsertStaticRoute",
      true
    )
  }

  private async putRouteFirst(
    route: CaddyRoute,
    label: string,
    accessLogs = false
  ): Promise<void> {
    return this.serializeIngress(() =>
      this.writeRouteFirst(route, label, accessLogs)
    )
  }

  private async writeRouteFirst(
    route: CaddyRoute,
    label: string,
    accessLogs: boolean
  ): Promise<void> {
    const routeId = route["@id"]
    const hosts = route.match?.flatMap((m) => m.host ?? []) ?? []
    if (usesCache(route)) await this.ensureCachePurge()
    // On a TLS dashboard with a private sslip.io base, generated and custom
    // hosts live on different listeners. Move an existing route in one PATCH
    // so a host change cannot leave two identical Caddy IDs or a stale redirect.
    const base = instanceDomainBase()
    const split = env.PLOYDOK_PUBLIC_SCHEME === "https" && isPrivateSslipDomain(base, base)
    const path = "/config/apps/http/servers" + (split ? "" : "/srv0/routes")
    const res = await fetch(this.baseUrl + path)
    if (!res.ok) {
      throw new Error(
        `CaddyClient.${label} GET routes failed: ${res.status} ${await res.text()}`
      )
    }
    const body = (await res.json()) as Record<string, CaddyServer> | CaddyRoute[] | null
    const servers = body && !Array.isArray(body) ? body : null
    if (split !== Boolean(servers)) {
      throw new Error(`CaddyClient.${label} unexpected server configuration`)
    }
    let target: CaddyServer | undefined
    let moved = false
    if (servers) {
      const local = hosts.length > 0 && hosts.every(host => isPrivateSslipDomain(host, base))
      const port = local ? ":80" : ":443"
      target = Object.values(servers).find(server => server.listen?.includes(port))
      if (!target) throw new Error(`CaddyClient.${label} missing listener ${port}`)
      for (const server of Object.values(servers)) {
        if (server === target || !server.routes?.some(r => r["@id"] === routeId)) continue
        server.routes = server.routes.filter(r => r["@id"] !== routeId)
        moved = true
      }
    }
    const routes = Array.isArray(body) ? body : target?.routes ?? []
    // Reordering unchanged apps on each reconciliation reloads Caddy and
    // disconnects WebSockets. Keep the existing order within the leading
    // group of managed host routes, ahead of the control-plane fallback.
    const index = routes.findIndex((candidate) => candidate["@id"] === routeId)
    const conflicts = new Set(hosts.flatMap((h) => domainCollisionCandidates(h.toLowerCase())))
    const inPlace =
      isDeepStrictEqual(routes[index], route) &&
      !routes.slice(index + 1).some((other) => other["@id"] === routeId) &&
      routes.slice(0, index).every(
        (other) =>
          other["@id"]?.startsWith("ploydok-") &&
          other.match?.length &&
          other.match.every(
            (m) => m.host?.length && m.host.every((h) => !conflicts.has(h.toLowerCase()))
          )
      )
    if (!inPlace || moved) {
      const nextRoutes = [
        route,
        ...routes.filter((candidate) => candidate["@id"] !== routeId),
      ]
      if (target) target.routes = nextRoutes
      const etag = res.headers.get("etag")
      const patchRes = await fetch(this.baseUrl + path, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          ...(etag ? { "If-Match": etag } : {}),
        },
        body: JSON.stringify(servers ?? nextRoutes),
      })
      if (!patchRes.ok)
        throw new Error(
          `CaddyClient.${label} PATCH routes failed: ${patchRes.status} ${await patchRes.text()}`
        )
    }
    if (accessLogs) await this.writeRequestLogging(hosts, false)
    if (routeId) await this.mirrorToTunnel(routeId, route.handle ?? [])
  }

  private async readRoute(id: string): Promise<CaddyRoute | null> {
    const res = await fetch(`${this.baseUrl}/id/${id}`)
    if (res.status === 404) return null
    if (!res.ok) throw new Error(`Caddy route read failed: ${res.status}`)
    const route = (await res.json().catch(() => null)) as CaddyRoute | null
    return route?.["@id"] === id ? route : null
  }

  /**
   * Every write of an app route also updates what its tunnels serve. The route
   * itself is already live here, so a failure must not undo a deployment:
   * ingress reconciliation copies the route again within a minute.
   */
  private async mirrorToTunnel(
    routeId: string,
    handle: CaddyHandler[]
  ): Promise<void> {
    const id = `${routeId}-tunnels`
    try {
      const mirror = await this.readRoute(id)
      if (!mirror || isDeepStrictEqual(mirror.handle, handle)) return
      await this.writeOrFail("PATCH", `/id/${id}`, { ...mirror, handle }, id)
    } catch (err) {
      log.warn({ err, routeId }, "caddy tunnel route update failed")
    }
  }

  /** Public hostnames that tunnels currently serve for this app. */
  async getTunnelHosts(appId: string): Promise<string[]> {
    const route = await this.readRoute(tunnelRouteId(appId))
    return route?.match?.flatMap((m) => m.host ?? []) ?? []
  }

  /**
   * Serve exactly these hostnames to tunnels, with the handlers of the app's
   * own route. An app without a route (stopped) answers 503 until its next
   * publication.
   */
  async setTunnelHosts(appId: string, hostnames: string[]): Promise<void> {
    const id = tunnelRouteId(appId)
    const hosts = [...hostnames].sort()
    await this.serializeIngress(async () => {
      const current = await this.readRoute(id)
      if (!hosts.length) {
        if (current) await this.deleteRoute(id)
        return
      }
      await this.ensureBootstrap()
      const main = await this.readRoute(`ploydok-${appId}`)
      const route: CaddyRoute = {
        "@id": id,
        match: [{ host: hosts }],
        handle: main?.handle ?? [
          { handler: "static_response", status_code: 503 },
        ],
        terminal: true,
      }
      if (current) {
        if (!isDeepStrictEqual(current, route))
          await this.writeOrFail("PATCH", `/id/${id}`, route, id)
      } else {
        await this.retryOnConflict(async () => {
          const servers = (await this.getConfig()).apps?.http?.servers
          if (!servers?.[TUNNEL_SERVER])
            await this.putOrFail(TUNNEL_SERVER_PATH, tunnelServer, id)
        })
        await this.writeOrFail("POST", TUNNEL_SERVER_PATH + "/routes", route, id)
      }
      await this.writeRequestLogging(hosts, false)
    })
  }

  /** Drop the tunnel routes of apps that no longer have a tunnel hostname. */
  async pruneTunnelRoutes(appIds: string[]): Promise<void> {
    const keep = new Set(appIds.map(tunnelRouteId))
    await this.serializeIngress(async () => {
      const server = (await this.getConfig()).apps?.http?.servers?.[
        TUNNEL_SERVER
      ]
      for (const { "@id": id } of server?.routes ?? [])
        if (id && !keep.has(id)) await this.deleteRoute(id)
    })
  }

  private async deleteRoute(id: string): Promise<void> {
    const res = await fetch(`${this.baseUrl}/id/${id}`, { method: "DELETE" })
    if (res.ok || res.status === 404) return
    throw new Error(
      `CaddyClient.removeRoute failed: ${res.status} ${await res.text()}`
    )
  }

  /** Rebuilt by ingress reconciliation after Caddy reloads its base Caddyfile. */
  async ensureRequestLogging(
    hosts: string[],
    authoritative = true
  ): Promise<void> {
    return this.serializeIngress(() =>
      this.writeRequestLogging(hosts, authoritative)
    )
  }

  private async writeRequestLogging(
    hosts: string[],
    authoritative: boolean
  ): Promise<void> {
    const config = await this.getConfig()
    const logs = config.logging?.logs ?? {}
    const defaultLog = requestDefaultLogOutput(logs.default)
    if (
      !isDeepStrictEqual(logs[REQUEST_LOGGER], requestLogOutput) ||
      !isDeepStrictEqual(logs.default, defaultLog)
    ) {
      const next = {
        ...config.logging,
        logs: { ...logs, default: defaultLog, [REQUEST_LOGGER]: requestLogOutput },
      }
      await this.setRequestLogConfig("/config/logging", next)
    }
    for (const [name, server] of Object.entries(
      config.apps?.http?.servers ?? {}
    )) {
      const currentHosts = Object.entries(server.logs?.logger_names ?? {})
        .filter(([, names]) =>
          (Array.isArray(names) ? names : [names]).includes(REQUEST_LOGGER)
        )
        .map(([host]) => host)
      const selected = authoritative
        ? hosts
        : [...new Set([...currentHosts, ...hosts])]
      const nextLogs = requestServerLogs(server, selected)
      if (!isDeepStrictEqual(server.logs, nextLogs)) {
        await this.setRequestLogConfig(
          `/config/apps/http/servers/${name}/logs`,
          nextLogs
        )
      }
      const nextRoutes = (server.routes ?? []).map((route) =>
        route["@id"]?.startsWith("ploydok-") &&
        route.match?.some((m) =>
          m.host?.some((host) => selected.includes(host))
        )
          ? withRequestId(route)
          : route
      )
      if (!isDeepStrictEqual(nextRoutes, server.routes ?? [])) {
        const res = await fetch(
          `${this.baseUrl}/config/apps/http/servers/${name}/routes`,
          {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(nextRoutes),
          }
        )
        if (!res.ok)
          throw new Error(
            `Caddy request correlation update failed: ${res.status}`
          )
      }
    }
  }

  private async setRequestLogConfig(
    path: string,
    body: unknown
  ): Promise<void> {
    // Caddy PUT strictly creates object keys. POST also replaces existing keys.
    const res = await fetch(`${this.baseUrl}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
    if (!res.ok)
      throw new Error(`Caddy request logging update failed: ${res.status}`)
  }

  /**
   * Remove a route by appId. Idempotent: 404 is treated as success.
   */
  async removeRoute(appId: string): Promise<void> {
    return this.serializeIngress(async () => {
      const routeId = `ploydok-${appId}`
      await this.deleteRoute(routeId)
      await this.mirrorToTunnel(routeId, [
        { handler: "static_response", status_code: 503 },
      ])
    })
  }

  // ---------------------------------------------------------------------------
  // M3.3 — upstream management for blue-green deploy
  // ---------------------------------------------------------------------------

  /**
   * Set (upsert) the upstream dial target for an app route.
   * Idempotent: if the route exists, its upstreams array is replaced.
   * If the route does not exist, creates a new one with the given upstream.
   *
   * @param appId   The app id (used as route @id `ploydok-{appId}` and host matcher).
   * @param host    The virtual host the route matches (e.g. "myapp.ploydok.local").
   * @param upstream `{ host, port }` of the target container on the ploydok-public network.
   */
  async setUpstream(
    appId: string,
    host: string,
    upstream: { host: string; port: number },
    /** Required: a write without them removes the protection of the app. */
    middlewares: CaddyMiddlewares
  ): Promise<void> {
    const dial = `${upstream.host}:${upstream.port}`
    await this.upsertRoute({
      host,
      upstream: dial,
      appId,
      middlewares,
    })
  }

  /**
   * Get the current upstream dial string for an app route, or null if the route
   * does not exist / has no reverse_proxy handler.
   */
  async getUpstream(
    appId: string
  ): Promise<{ host: string; port: number } | null> {
    const routeId = `ploydok-${appId}`

    const res = await fetch(`${this.baseUrl}/id/${routeId}`, {
      signal: AbortSignal.timeout(1_500),
    })
    if (res.status === 404) return null
    if (!res.ok) {
      throw new Error(
        `CaddyClient.getUpstream failed: ${res.status} ${await res.text()}`
      )
    }

    let route: CaddyRoute
    try {
      route = (await res.json()) as CaddyRoute
    } catch {
      return null
    }

    // Find the first reverse_proxy handle and extract its first upstream dial.
    for (const handle of route.handle ?? []) {
      if (handle.handler === "reverse_proxy") {
        const rp = handle as { upstreams?: Array<{ dial?: string }> }
        const dial = rp.upstreams?.[0]?.dial ?? ""
        if (!dial) return null
        // dial format: "host:port"
        const colonIdx = dial.lastIndexOf(":")
        if (colonIdx === -1) return null
        const h = dial.slice(0, colonIdx)
        const p = parseInt(dial.slice(colonIdx + 1), 10)
        if (!h || isNaN(p)) return null
        return { host: h, port: p }
      }
    }
    return null
  }

  /**
   * Get the exact host matcher currently attached to an app's primary route.
   * The route id scopes this read to the app, so an unrelated route cannot
   * prove ownership of the hostname.
   */
  async getRouteHost(appId: string): Promise<string | null> {
    const routeId = `ploydok-${appId}`

    const res = await fetch(`${this.baseUrl}/id/${routeId}`, {
      signal: AbortSignal.timeout(1_500),
    })
    if (res.status === 404) return null
    if (!res.ok) {
      throw new Error(
        `CaddyClient.getRouteHost failed: ${res.status} ${await res.text()}`
      )
    }

    let route: CaddyRoute
    try {
      route = (await res.json()) as CaddyRoute
    } catch {
      return null
    }

    const hosts = route.match?.flatMap((matcher) => matcher.host ?? []) ?? []
    return hosts[0] ?? null
  }

  /**
   * Remove the upstream route for an app. Idempotent: 404 is treated as success.
   * Delegates to the existing `removeRoute` method.
   */
  async removeUpstream(appId: string): Promise<void> {
    return this.removeRoute(appId)
  }

  /**
   * Ensure Caddy has a minimal working config with srv0 (`:443`) and srv1 (`:80`).
   * Idempotent: no-op if srv0 already exists.
   */
  async ensureBootstrap(): Promise<void> {
    return this.retryOnConflict(() => this.doEnsureBootstrap())
  }

  private async doEnsureBootstrap(): Promise<void> {
    const config = await this.getConfig()

    // Already bootstrapped
    if (config.apps?.http?.servers?.["srv0"]) {
      return
    }

    // srv0 sur :80, auto_https off → dev HTTP pur. En prod une config
    // séparée upgrade vers :443 + ACME.
    const srv0 = {
      listen: [":80"],
      routes: [],
      automatic_https: { disable: true },
    }

    // Chirurgical : on remonte progressivement jusqu'au niveau d'ancêtre
    // existant, et on crée srv0 avec le minimum de payload. Aucune requête
    // ne peut écraser un état existant (tous les parents non-existants sont
    // créés via PUT, jamais POST/PATCH sur /config/apps).
    if (config.apps?.http?.servers) {
      // servers existe → on ajoute juste srv0
      await this.putOrFail(
        `/config/apps/http/servers/srv0`,
        srv0,
        "servers.srv0"
      )
      return
    }
    if (config.apps?.http) {
      // http existe → on crée servers avec srv0
      await this.putOrFail(
        `/config/apps/http/servers`,
        { srv0 },
        "http.servers"
      )
      return
    }
    if (config.apps) {
      // apps existe → on crée http avec servers+srv0
      await this.putOrFail(
        `/config/apps/http`,
        { servers: { srv0 } },
        "apps.http"
      )
      return
    }
    // Config totalement vide → POST /config/apps est sûr (rien à écraser).
    await this.putOrFail(
      `/config/apps`,
      { http: { servers: { srv0 } } },
      "apps"
    )
  }

  async ensureLayer4Bootstrap(): Promise<void> {
    // Dedup concurrent callers: two database spawns racing through
    // upsertTcpProxy would each read the config and both issue a PUT
    // on /config/apps/layer4, silently clobbering peer server entries.
    if (this.bootstrapL4InFlight) return this.bootstrapL4InFlight
    this.bootstrapL4InFlight = this.retryOnConflict(() =>
      this.doEnsureLayer4Bootstrap()
    ).finally(() => {
      this.bootstrapL4InFlight = null
    })
    return this.bootstrapL4InFlight
  }

  private async doEnsureLayer4Bootstrap(): Promise<void> {
    const config = await this.getConfig()

    if (config.apps?.layer4?.servers) {
      return
    }

    if (config.apps?.layer4) {
      await this.putOrFail(`/config/apps/layer4/servers`, {}, "layer4.servers")
      return
    }

    if (config.apps) {
      await this.putOrFail(
        `/config/apps/layer4`,
        { servers: {} },
        "apps.layer4"
      )
      return
    }

    await this.putOrFail(`/config/apps`, { layer4: { servers: {} } }, "apps")
  }

  /** Returns false when Caddy already serves this exact proxy. */
  async upsertTcpProxy({
    serverId,
    listenPort,
    upstream,
  }: {
    serverId: string
    listenPort: number
    upstream: string
  }): Promise<boolean> {
    await this.ensureLayer4Bootstrap()

    const route: CaddyLayer4Route = {
      "@id": serverId,
      handle: [
        {
          handler: "proxy",
          upstreams: [{ dial: [upstream] }],
        },
      ],
    }

    const server: CaddyLayer4Server = {
      listen: [`:${listenPort}`],
      routes: [route],
    }

    const path = `/config/apps/layer4/servers/${serverId}`
    const label = `layer4.servers.${serverId}`
    return this.retryOnConflict(async () => {
      const config = await this.getConfig()
      const existing = config.apps?.layer4?.servers?.[serverId]
      if (existing && isDeepStrictEqual(existing, server)) return false
      // PUT only creates: Caddy answers 409 when the key exists.
      await this.writeOrFail(existing ? "PATCH" : "PUT", path, server, label)
      return true
    })
  }

  async removeTcpProxy(serverId: string): Promise<void> {
    await this.ensureLayer4Bootstrap()
    const res = await fetch(
      `${this.baseUrl}/config/apps/layer4/servers/${serverId}`,
      {
        method: "DELETE",
      }
    )

    if (res.ok || res.status === 404) return

    throw new Error(
      `CaddyClient.removeTcpProxy failed: ${res.status} ${await res.text()}`
    )
  }

  /**
   * Upsert a Caddy TLS automation policy for a hostname to use DNS-01 challenge.
   * Idempotent: replaces an existing policy for the same subject if present.
   */
  async upsertDns01TlsPolicy(
    hostname: string,
    provider: string,
    providerConfig: Record<string, string>
  ): Promise<void> {
    return this.serializeIngress(async () => {
      const config = await this.getConfig()
      const existingPolicies = config.apps?.tls?.automation?.policies ?? []

      const filtered = existingPolicies.filter(
        (p) => !(p.subjects?.length === 1 && p.subjects[0] === hostname)
      )
      const policy = this.buildDns01TlsPolicy(
        hostname,
        provider,
        providerConfig
      )
      if (
        filtered.length === existingPolicies.length - 1 &&
        existingPolicies.some((p) => isDeepStrictEqual(p, policy))
      )
        return

      const policies = [policy, ...filtered]
      const tls = config.apps?.tls
      const [path, body] = !tls
        ? ["/config/apps/tls", { automation: { policies } }]
        : !tls.automation
          ? ["/config/apps/tls/automation", { policies }]
          : ["/config/apps/tls/automation/policies", policies]
      const res = await fetch(`${this.baseUrl}${path}`, {
        method: tls?.automation?.policies ? "PATCH" : "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      })
      // Provider validation failures can quote the submitted credentials.
      if (!res.ok)
        throw new Error(`Caddy DNS-01 policy rejected (${res.status})`)
    })
  }

  /**
   * Cloudflare discovers the zone through its API. zone_id belongs to the REST client only.
   */
  buildDns01TlsPolicy(
    hostname: string,
    provider: string,
    providerConfig: Record<string, string>
  ): CaddyTlsPolicy {
    const credentials = { ...providerConfig }
    if (provider === "cloudflare") delete credentials.zone_id
    return {
      subjects: [hostname],
      issuers: [
        {
          module: "acme",
          challenges: {
            dns: {
              provider: {
                name: provider,
                ...credentials,
              },
            },
          },
        },
      ],
    }
  }

  /**
   * Caddy refuses with 409 to create a key that a concurrent writer (another
   * CaddyClient, another process) created after our read. Read again and create
   * only what is still missing. Each conflict means one more level exists
   * (apps, app, servers), so three retries always reach the end.
   */
  private async retryOnConflict<T>(operation: () => Promise<T>): Promise<T> {
    for (let retriesLeft = 3; ; retriesLeft--) {
      try {
        return await operation()
      } catch (err) {
        if (!(err instanceof CaddyConflictError) || retriesLeft === 0) throw err
      }
    }
  }

  private putOrFail(path: string, body: unknown, label: string): Promise<void> {
    return this.writeOrFail("PUT", path, body, label)
  }

  private async writeOrFail(
    method: "PUT" | "PATCH" | "POST",
    path: string,
    body: unknown,
    label: string
  ): Promise<void> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
    if (res.ok) return
    const message = `CaddyClient.ensureBootstrap failed creating ${label}: ${res.status} ${await res.text()}`
    throw res.status === 409
      ? new CaddyConflictError(message)
      : new Error(message)
  }
}
