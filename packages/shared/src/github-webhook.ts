// SPDX-License-Identifier: AGPL-3.0-only

const hookPath = "/github/webhook"

/** Events Ploydok deploys from. */
export const GITHUB_WEBHOOK_EVENTS = ["push", "pull_request"] as const

/** What GitHub knows of an App's webhook. It does not expose its Active box. */
export interface GitHubAppWebhook {
  url: string | null
  missingEvents: string[]
  lastDelivery: { at: string; delivered: boolean } | null
  /** Page of the App on GitHub, where its events are chosen. */
  settingsUrl: string
}

function isLocalAddress(host: string): boolean {
  if (host.startsWith("[")) {
    // WHATWG URLs normalize IPv6 (including IPv4-mapped addresses) and keep brackets.
    return /^\[(?:::|f[cd]|fe[89ab]|ff)/.test(host)
  }
  if (
    !host.includes(".") ||
    /\.(?:localhost|local|internal|lan|home\.arpa|test|invalid)$/.test(host)
  ) {
    return true
  }
  // The installer generates domains like app.192-168-1-38.sslip.io for LAN hosts.
  const ip = host.match(
    /(?:^|[.-])(\d{1,3})[.-](\d{1,3})[.-]\d{1,3}[.-]\d{1,3}(?:\.(?:sslip|nip)\.io)?$/
  )
  if (!ip) return false
  const a = Number(ip[1])
  const b = Number(ip[2])
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  )
}

/** A candidate for GitHub delivery. Only a signed delivery proves reachability. */
export function githubWebhookUrl(input: string): string | null {
  const value = input.trim()
  if (!/^https:\/\/[^/?#\\\s@]+(?:\/github\/webhook)?\/?$/i.test(value))
    return null
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return null
  }
  const host = url.hostname.replace(/\.$/, "")
  if (url.port === "0" || isLocalAddress(host)) return null
  if (url.pathname !== "/" && url.pathname.replace(/\/$/, "") !== hookPath)
    return null
  return url.origin + hookPath
}

/** The hook belongs to the App, independent of browser callbacks and App visibility. */
export function withGitHubWebhook<T extends Record<string, unknown>>(
  manifest: T,
  endpoint: string | null
) {
  const { hook_attributes: _hook, default_events: _events, ...base } = manifest
  const url = endpoint === null ? null : githubWebhookUrl(endpoint)
  if (!url) return base
  return {
    ...base,
    hook_attributes: { url },
    default_events: [...GITHUB_WEBHOOK_EVENTS],
  }
}
