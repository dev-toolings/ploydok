// SPDX-License-Identifier: AGPL-3.0-only
// Swarm starts the API alongside the services it depends on. Retry only
// startup/transport failures, never authentication, schema or migration errors.
const starting = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "CONNECT_TIMEOUT",
  "CONNECTION_CLOSED",
  "57P03", // Postgres cannot accept connections yet
])

export async function waitForDependency(
  name: "postgres" | "redis",
  probe: () => Promise<void>,
  budgetMs = 30_000, // API healthcheck start_period
  intervalMs = 500
): Promise<void> {
  const expired = new Error(`${name} was not ready in time`)
  const deadline = Promise.withResolvers<never>()
  const timer = setTimeout(() => deadline.reject(expired), budgetMs)
  try {
    while (true) {
      try {
        await Promise.race([probe(), deadline.promise])
        return
      } catch (error) {
        if (error === expired) throw error
        const code =
          error instanceof Error && "code" in error ? error.code : null
        const loading =
          name === "redis" &&
          error instanceof Error &&
          error.message.startsWith("LOADING ")
        if (!loading && !(typeof code === "string" && starting.has(code))) {
          throw new Error(`${name} startup check failed`)
        }
      }
      await Promise.race([Bun.sleep(intervalMs), deadline.promise])
    }
  } finally {
    clearTimeout(timer)
  }
}
