// SPDX-License-Identifier: AGPL-3.0-only
import type { apps, Db } from "@ploydok/db"
import { syncAppDomainAliases } from "../domains/routing"
import { caddyStaticRootForApp } from "../worker/handlers/build-static"
import { appRouteMiddlewares } from "./app-middlewares"
import type { CaddyClient } from "./client"

/** Rewrites the live routes of an app after its CDN or protection changed. */
export async function syncAppRoutes(
  db: Db,
  app: typeof apps.$inferSelect,
  caddy: CaddyClient
): Promise<void> {
  if (!app.domain) return
  const middlewares = await appRouteMiddlewares(db, app.id)

  if (app.build_method === "static") {
    // Not deployed yet: the first deployment publishes with these settings.
    if (!(await caddy.getRouteHost(app.id))) return
    const site = {
      root: caddyStaticRootForApp(app.id),
      spaFallback: app.static_spa_fallback,
    }
    await caddy.upsertStaticRoute({
      ...site,
      appId: app.id,
      host: app.domain,
      middlewares,
    })
    const aliases = await syncAppDomainAliases({
      db,
      appId: app.id,
      static: site,
      caddy,
      middlewares,
    })
    if (aliases.errors.length) throw new Error(aliases.errors.join("; "))
    return
  }

  const upstream =
    (await caddy.getUpstream(app.id)) ??
    (app.container_id
      ? {
          host: app.container_id,
          port: app.healthcheck_port ?? app.runtime_port ?? 3000,
        }
      : null)
  if (!upstream) return
  await caddy.setUpstream(app.id, app.domain, upstream, middlewares)
  const aliases = await syncAppDomainAliases({
    db,
    appId: app.id,
    upstream,
    caddy,
    middlewares,
  })
  if (aliases.errors.length) throw new Error(aliases.errors.join("; "))
}
