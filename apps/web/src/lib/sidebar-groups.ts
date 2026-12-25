// SPDX-License-Identifier: AGPL-3.0-only
import { createIsomorphicFn } from "@tanstack/react-start"

const COOKIE = "ploydok-sidebar-collapsed"

function parse(value: string | undefined): Array<string> {
  return (value ?? "").split(".").filter((id) => /^[a-z-]+$/.test(id))
}

/**
 * Collapsed sidebar groups, read from a cookie so the server renders the
 * same markup the browser hydrates: no group opens and closes on reload.
 */
export const readCollapsedNavGroups = createIsomorphicFn()
  .client((): Array<string> => {
    const match = document.cookie.match(new RegExp(`(?:^|; )${COOKIE}=([^;]*)`))
    return parse(match?.[1])
  })
  .server(async (): Promise<Array<string>> => {
    try {
      const { getCookies } = await import("@tanstack/react-start/server")
      return parse(getCookies()[COOKIE])
    } catch {
      return []
    }
  })

export function writeCollapsedNavGroups(ids: Iterable<string>): void {
  const secure = window.location.protocol === "https:" ? "; Secure" : ""
  document.cookie = `${COOKIE}=${[...ids].join(".")}; Path=/; Max-Age=31536000; SameSite=Lax${secure}`
}
