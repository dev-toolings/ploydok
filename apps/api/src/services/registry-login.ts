// SPDX-License-Identifier: AGPL-3.0-only
//
// Checks registry credentials the way `docker login` does. Hosted registries
// answer 401 to Basic auth on /v2/ even when the password is right: they
// advertise a token endpoint, and only that endpoint validates the account.

import { fetchSafeOutbound, resolveSafeOutboundUrl } from "../security/ssrf"

export type RegistryLoginResult =
  /** The registry accepted the credentials. */
  | "accepted"
  /** The registry rejected the credentials. */
  | "rejected"
  /** The registry answered without asking for credentials. */
  | "not_required"
  /** No usable answer: private network, timeout, unexpected response. */
  | "unreachable"

const TIMEOUT_MS = 10_000
const DOCKER_HUB = "docker.io"
const DOCKER_HUB_API = "registry-1.docker.io"
const DOCKER_HUB_ALIASES = new Set([
  DOCKER_HUB,
  DOCKER_HUB_API,
  "index.docker.io",
  "registry.hub.docker.com",
  "hub.docker.com",
])

/**
 * Reduces what users paste (scheme, path, Docker Hub aliases) to a registry
 * host. Keeps an explicit http:// so a plain-text registry stays reachable.
 */
export function normalizeRegistryHost(input: string): string | null {
  const value = input.trim()
  let url: URL
  try {
    url = new URL(
      /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`
    )
  } catch {
    return null
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null
  if (!url.host || url.username || url.password) return null
  if (DOCKER_HUB_ALIASES.has(url.hostname)) return DOCKER_HUB
  return url.protocol === "http:" ? `http://${url.host}` : url.host
}

function apiBase(registryHost: string): string {
  if (registryHost === DOCKER_HUB) return `https://${DOCKER_HUB_API}`
  return registryHost.startsWith("http://")
    ? registryHost
    : `https://${registryHost}`
}

function tokenUrl(challenge: string, base: string): URL | null {
  const param = (name: string) =>
    challenge.match(new RegExp(`\\b${name}="([^"]*)"`, "i"))?.[1]
  const realm = param("realm")
  if (!realm) return null
  let url: URL
  try {
    url = new URL(realm)
  } catch {
    return null
  }
  // Never downgrade: the password must not leave an https registry in clear.
  if (url.protocol !== "https:" && url.protocol !== new URL(base).protocol) {
    return null
  }
  const service = param("service")
  if (service) url.searchParams.set("service", service)
  return url
}

export async function verifyRegistryLogin(input: {
  registryHost: string
  username: string
  password: string
}): Promise<RegistryLoginResult> {
  const base = apiBase(input.registryHost)
  const authorization = `Basic ${Buffer.from(
    `${input.username}:${input.password}`
  ).toString("base64")}`
  const get = (url: string | URL, headers: Record<string, string> = {}) =>
    fetchSafeOutbound(url, {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })

  try {
    await resolveSafeOutboundUrl(base)
    const probe = await get(`${base}/v2/`)
    if (probe.ok) return "not_required"
    if (probe.status !== 401) return "unreachable"

    const challenge = probe.headers.get("www-authenticate") ?? ""
    const bearer = /^\s*bearer\b/i.test(challenge)
    const target = bearer ? tokenUrl(challenge, base) : `${base}/v2/`
    if (!target) return "unreachable"
    await resolveSafeOutboundUrl(target)

    const login = await get(target, { authorization })
    if (login.ok) return "accepted"
    return login.status === 401 || login.status === 403
      ? "rejected"
      : "unreachable"
  } catch {
    return "unreachable"
  }
}
