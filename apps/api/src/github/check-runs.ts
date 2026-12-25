// SPDX-License-Identifier: AGPL-3.0-only
import type { InstallationAccess } from "./installation-tokens"
import { requestGitHub } from "./request"

export interface CheckRunInput {
  repoFullName: string
  sha: string
  name: string
  /** Identity of the attempt: several builds can share a commit. */
  externalId: string
  state: "pending" | "success" | "failure" | "error"
  detailsUrl?: string
  summary?: string
}

// Pages of check runs scanned to find this attempt before creating one.
const MAX_PAGES = 10

/**
 * Creates or updates the check run of one build. Returns false when the App
 * may not write checks (403/404: the installation has not accepted the
 * permission), so the caller can fall back to a commit status.
 *
 * The run is found by its external id rather than a stored GitHub id: a POST
 * whose response was lost is then updated instead of duplicated.
 * Idea inspired by openship/packages/platform/src/engine/modules/github/check-runs.ts.
 */
export async function syncGitHubCheckRun(
  access: InstallationAccess,
  input: CheckRunInput
): Promise<boolean> {
  const repo = `/repos/${input.repoFullName}`
  const refused = (status: number) => status === 403 || status === 404

  let id: number | null = null
  for (let page = 1; page <= MAX_PAGES && id === null; page++) {
    const { status, data } = await requestGitHub(
      access,
      "GET",
      `${repo}/commits/${input.sha}/check-runs?filter=all&per_page=100&page=${page}&check_name=${encodeURIComponent(input.name)}`
    )
    if (refused(status)) return false
    // 422: the commit is not on GitHub (yet); nothing to attach a check to.
    if (status === 422) return true
    if (status !== 200) throw new Error(`check run listing returned ${status}`)
    const runs =
      (data as { check_runs?: { id: number; external_id?: string }[] } | null)
        ?.check_runs ?? []
    id = runs.find((run) => run.external_id === input.externalId)?.id ?? null
    if (runs.length < 100) break
  }

  const completed = input.state !== "pending"
  const body = {
    name: input.name,
    external_id: input.externalId,
    status: completed ? "completed" : "in_progress",
    ...(input.detailsUrl ? { details_url: input.detailsUrl } : {}),
    ...(completed
      ? {
          conclusion: input.state === "success" ? "success" : "failure",
          completed_at: new Date().toISOString(),
        }
      : {}),
    output: {
      title: input.name,
      summary: input.summary ?? (completed ? "Build finished." : "Build running."),
    },
  }

  const { status } =
    id === null
      ? await requestGitHub(access, "POST", `${repo}/check-runs`, {
          ...body,
          head_sha: input.sha,
        })
      : await requestGitHub(access, "PATCH", `${repo}/check-runs/${id}`, body)
  if (refused(status)) return false
  if (status === 422) return true
  if (status >= 300) throw new Error(`check run write returned ${status}`)
  return true
}
