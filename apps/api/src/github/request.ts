// SPDX-License-Identifier: AGPL-3.0-only
import type { InstallationAccess } from "./installation-tokens"

/** One authenticated REST call to the GitHub instance of an installation. */
export async function requestGitHub(
  access: InstallationAccess,
  method: "GET" | "POST" | "PATCH",
  path: string,
  body?: unknown
): Promise<{ status: number; data: unknown }> {
  const res = await fetch(`${access.urls.api}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${access.token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "ploydok",
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(15_000),
  })
  return { status: res.status, data: await res.json().catch(() => null) }
}
