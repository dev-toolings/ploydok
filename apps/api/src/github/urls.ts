// SPDX-License-Identifier: AGPL-3.0-only
import { isIP } from "node:net"

export interface GitHubUrls {
  /** Web origin, e.g. https://github.com */
  web: string
  /** REST API root, e.g. https://api.github.com */
  api: string
}

const GITHUB_WEB = "https://github.com"

export const GITHUB_DOT_COM: GitHubUrls = {
  web: GITHUB_WEB,
  api: "https://api.github.com",
}

export type ParsedGitHubBaseUrl =
  | { ok: true; baseUrl: string | null }
  | { ok: false }

/**
 * Validates the web address of a GitHub Enterprise instance. Nothing, or
 * github.com itself, means the default (null). The server calls this address,
 * so it must be a bare HTTPS origin on a qualified host name: no credentials,
 * path, query, IP literal or single-label host.
 */
export function parseGitHubBaseUrl(raw: unknown): ParsedGitHubBaseUrl {
  if (raw === undefined || raw === null) return { ok: true, baseUrl: null }
  if (typeof raw !== "string") return { ok: false }
  const trimmed = raw.trim()
  if (!trimmed) return { ok: true, baseUrl: null }

  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return { ok: false }
  }
  const host = url.hostname.toLowerCase()
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.pathname !== "/" && url.pathname !== "") ||
    !host.includes(".") ||
    host.endsWith(".localhost") ||
    isIP(host.replace(/^\[|\]$/g, "")) !== 0
  ) {
    return { ok: false }
  }
  return { ok: true, baseUrl: url.origin === GITHUB_WEB ? null : url.origin }
}

/** Derives the API root from the stored web origin of a GitHub App. */
export function githubUrls(baseUrl?: string | null): GitHubUrls {
  if (!baseUrl) return GITHUB_DOT_COM
  const { origin, host } = new URL(baseUrl)
  return {
    web: origin,
    // GitHub Enterprise Cloud with data residency serves the API on a
    // subdomain; GitHub Enterprise Server serves it under /api/v3.
    api: host.endsWith(".ghe.com") ? `https://api.${host}` : `${origin}/api/v3`,
  }
}

export function githubCloneUrl(
  urls: GitHubUrls,
  repoFullName: string,
  token: string
): string {
  return `https://x-access-token:${token}@${new URL(urls.web).host}/${repoFullName}.git`
}
