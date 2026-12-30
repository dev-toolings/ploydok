// SPDX-License-Identifier: AGPL-3.0-only
import type { InstallationAccess } from "./installation-tokens"
import { requestGitHub } from "./request"

export interface GitHubDeploymentInput {
  repoFullName: string
  sha: string
  /** Shown on GitHub; one per app, several apps can share a repository. */
  environment: string
  /** Identity of the attempt: several builds can share a commit. */
  buildId: string
  state: "pending" | "success" | "failure" | "error"
  environmentUrl?: string
  logUrl?: string
  description?: string
}

interface RawDeployment {
  id: number
  payload?: unknown
}

// GitHub returns the payload as an object, or as the string it was sent as.
function buildIdOf(deployment: RawDeployment): unknown {
  let payload = deployment.payload
  if (typeof payload === "string") {
    try {
      payload = JSON.parse(payload)
    } catch {
      return null
    }
  }
  return (payload as { ploydok_build?: unknown } | null)?.ploydok_build
}

/**
 * Records one build as a GitHub Deployment and sets its state. Does nothing
 * when the installation has not accepted the Deployments permission.
 *
 * The deployment is found by the build id in its payload rather than a stored
 * GitHub id, so a retried build updates it instead of adding a second one.
 */
export async function syncGitHubDeployment(
  access: InstallationAccess,
  input: GitHubDeploymentInput
): Promise<void> {
  const path = `/repos/${input.repoFullName}/deployments`
  const refused = (status: number) => status === 403 || status === 404
  const query = new URLSearchParams({
    sha: input.sha,
    environment: input.environment,
    per_page: "100",
  })

  const listed = await requestGitHub(access, "GET", `${path}?${query}`)
  if (refused(listed.status)) return
  if (listed.status !== 200)
    throw new Error(`deployment listing returned ${listed.status}`)
  let id = (listed.data as RawDeployment[]).find(
    (deployment) => buildIdOf(deployment) === input.buildId
  )?.id

  if (id === undefined) {
    const created = await requestGitHub(access, "POST", path, {
      ref: input.sha,
      environment: input.environment,
      payload: { ploydok_build: input.buildId },
      // The build already runs: GitHub must neither merge the default branch
      // into the ref nor wait for other checks.
      auto_merge: false,
      required_contexts: [],
    })
    // 422: the commit is not on GitHub (yet).
    if (refused(created.status) || created.status === 422) return
    if (created.status !== 201)
      throw new Error(`deployment creation returned ${created.status}`)
    id = (created.data as RawDeployment).id
  }

  const { status } = await requestGitHub(
    access,
    "POST",
    `${path}/${id}/statuses`,
    {
      state: input.state === "pending" ? "in_progress" : input.state,
      ...(input.logUrl ? { log_url: input.logUrl } : {}),
      ...(input.environmentUrl
        ? { environment_url: input.environmentUrl }
        : {}),
      ...(input.description
        ? { description: input.description.slice(0, 140) }
        : {}),
    }
  )
  if (status >= 300 && !refused(status))
    throw new Error(`deployment status returned ${status}`)
}
