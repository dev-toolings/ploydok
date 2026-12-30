// SPDX-License-Identifier: AGPL-3.0-only
import { createIsomorphicFn } from "@tanstack/react-start"

const COOKIE_PREFIX = "ploydok-databases-"

export function parseDatabaseCount(
  value: string | undefined
): number | undefined {
  return value && /^\d{1,6}$/.test(value) ? Number(value) : undefined
}

/**
 * Database count seen on the last visit of a workspace. The server and the
 * browser read the same cookie, so the loading state already has the shape of
 * the page that follows: an empty state or a list.
 */
export const readDatabaseCountHint = createIsomorphicFn()
  .client((orgSlug: string): number | undefined => {
    const name = `${COOKIE_PREFIX}${orgSlug}=`
    const entry = document.cookie
      .split("; ")
      .find((cookie) => cookie.startsWith(name))
    return parseDatabaseCount(entry?.slice(name.length))
  })
  .server(async (orgSlug: string): Promise<number | undefined> => {
    try {
      const { getCookies } = await import("@tanstack/react-start/server")
      return parseDatabaseCount(getCookies()[`${COOKIE_PREFIX}${orgSlug}`])
    } catch {
      return undefined
    }
  })

export function writeDatabaseCountHint(orgSlug: string, count: number): void {
  const secure = window.location.protocol === "https:" ? "; Secure" : ""
  document.cookie = `${COOKIE_PREFIX}${orgSlug}=${count}; Path=/; Max-Age=31536000; SameSite=Lax${secure}`
}
