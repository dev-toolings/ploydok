// SPDX-License-Identifier: AGPL-3.0-only
import type { Context, Env, Input, Next } from "hono"
import { matchedRoutes } from "hono/route"
import type { RouterRoute } from "hono/types"
import { findTargetHandler } from "hono/utils/handler"
import { tokenHasScope } from "@ploydok/shared"
import type { AuthUser } from "./middleware"

// Generic so the next handler keeps its typed path params.
type ScopeGuard = <E extends Env, P extends string, I extends Input>(
  c: Context<E, P, I>,
  next: Next
) => Promise<Response | void>

const scopeGuards = new WeakSet<object>()

function scopeGuard(guard: ScopeGuard): ScopeGuard {
  scopeGuards.add(guard)
  return guard
}

/** Whether one of these route entries is a requireScope / requireAnyScope. */
export function hasScopeGuard(
  routes: ReadonlyArray<Pick<RouterRoute, "handler">>
): boolean {
  // A router with its own onError wraps its handlers when it is mounted.
  return routes.some(({ handler }) =>
    scopeGuards.has(findTargetHandler(handler))
  )
}

/**
 * Whether the requested route accepts API tokens. A route opts in by declaring
 * the scope it needs; every other route is reserved to browser sessions.
 */
export function routeAcceptsApiTokens(c: Context): boolean {
  return hasScopeGuard(matchedRoutes(c))
}

/**
 * Middleware factory : exige qu'un token PAT ait un scope donné.
 *
 * Une session cookie classique (sans `token_scopes`) passe (équivalent à
 * `admin:*`) — l'UI web a accès complet via session. Le scope check ne
 * s'applique qu'aux PAT.
 */
export function requireScope(required: string) {
  return scopeGuard(async (c, next) => {
    const user = (c as Context).get("user") as AuthUser | undefined

    if (!user) {
      return c.json(
        {
          error: {
            code: "UNAUTHENTICATED",
            message: "Authentication required",
          },
        },
        401
      )
    }

    if (!user.token_scopes) {
      // Session cookie — bypass.
      await next()
      return
    }

    if (!tokenHasScope(user.token_scopes, required)) {
      return c.json(
        {
          error: {
            code: "FORBIDDEN",
            message: `Token missing required scope: ${required}`,
          },
        },
        403
      )
    }

    await next()
  })
}

export function requireAnyScope(requiredScopes: readonly string[]) {
  return scopeGuard(async (c, next) => {
    const user = (c as Context).get("user") as AuthUser | undefined

    if (!user) {
      return c.json(
        {
          error: {
            code: "UNAUTHENTICATED",
            message: "Authentication required",
          },
        },
        401
      )
    }

    if (!user.token_scopes) {
      await next()
      return
    }

    if (
      !requiredScopes.some((required) =>
        tokenHasScope(user.token_scopes ?? [], required)
      )
    ) {
      return c.json(
        {
          error: {
            code: "FORBIDDEN",
            message: `Token missing one of required scopes: ${requiredScopes.join(", ")}`,
          },
        },
        403
      )
    }

    await next()
  })
}
