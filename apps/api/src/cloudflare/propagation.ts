// SPDX-License-Identifier: AGPL-3.0-only
import { resolve4, resolveNs, Resolver } from "node:dns/promises"

const POLL_MS = 1_000

/** A resolver caches "not found" too, so each question needs a new one. */
function ask(servers: string[], hostname: string): Promise<string[]> {
  const resolver = new Resolver({ timeout: 1_500, tries: 1 })
  resolver.setServers(servers)
  return resolver.resolve4(hostname)
}

/**
 * Wait until every name server of the zone knows the hostname.
 *
 * Only the zone's own servers are asked. Asking a normal resolver too early
 * makes it remember "no such address" for up to 30 minutes, for everyone behind
 * it: the address then looks broken although it works.
 */
export async function waitForAuthoritativeDns(
  hostname: string,
  zone: string,
  deadline: number
): Promise<boolean> {
  try {
    const servers = await Promise.all(
      (await resolveNs(zone)).map((name) => resolve4(name))
    )
    while (servers.length) {
      const answers = await Promise.allSettled(
        servers.map((addresses) => ask(addresses, hostname))
      )
      if (answers.every((a) => a.status === "fulfilled" && a.value.length))
        return true
      if (Date.now() + POLL_MS > deadline) return false
      await Bun.sleep(POLL_MS)
    }
  } catch {
    // Outgoing DNS may be filtered here: we cannot tell, so do not claim it.
  }
  return false
}
