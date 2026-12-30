// SPDX-License-Identifier: AGPL-3.0-only
import type { Db } from "@ploydok/db"
import type { CommitStatusInput } from "@ploydok/shared"
import { syncGitHubCheckRun } from "../github/check-runs"
import { syncGitHubDeployment } from "../github/deployments"
import { getInstallationAccess } from "../github/installation-tokens"
import { resolveGitLabConnection } from "../gitlab/connection"
import { buildPublicUrl, instanceAppEndpoint } from "../domains/app-domain"
import { childLogger } from "../logger"
import { env } from "../env"
import { getProvider } from "./index"
import type { Redis } from "@ploydok/db"

const log = childLogger("commit-status")

const CONTEXT = "ploydok/build"

export interface AppForCommitStatus {
  id: string
  name: string
  domain?: string | null
  git_provider: string | null
  repo_full_name: string | null
  github_installation_id: string | null
  gitlab_credential_user_id?: string | null
  owner_id: string
  post_commit_status: boolean
}

export interface PostCommitStatusOptions {
  sha: string
  state: CommitStatusInput["state"]
  description?: string
  buildId?: string
  buildNumber?: number
  durationMs?: number
  /** Re-check deploy ownership immediately before provider network calls. */
  beforeSend?: () => Promise<void>
}

/**
 * Post a commit status to GitHub or GitLab for the given app.
 * Failures are caught and logged — never thrown — so the deploy pipeline
 * is never broken by a commit status failure.
 */
export async function postCommitStatusForApp(
  db: Db,
  redis: Redis,
  app: AppForCommitStatus,
  opts: PostCommitStatusOptions
): Promise<void> {
  if (!app.post_commit_status) return
  if (!app.repo_full_name) return

  const provider = app.git_provider
  if (provider !== "github" && provider !== "gitlab") return

  const { sha, state, buildId } = opts

  // Dedup: skip if we already sent the exact same state for this sha+context in the last 60s
  await opts.beforeSend?.()
  const dedupKey = `status:sent:${sha}:${CONTEXT}:${state}`
  const isNew = await redis.set(dedupKey, "1", "EX", 60, "NX").catch(() => null)
  if (isNew === null) {
    log.debug({ sha, state, appId: app.id }, "commit status dedup — skip")
    return
  }

  const pathParts = app.repo_full_name.split("/").filter(Boolean)
  const repo = pathParts.pop()
  const owner = pathParts.join("/")
  if (!owner || !repo) return

  const targetUrl = buildId
    ? `${env.WEB_ORIGIN}/apps/${app.id}/deployments`
    : undefined

  let description = opts.description
  if (!description && opts.buildNumber != null) {
    if (opts.durationMs != null) {
      const secs = Math.round(opts.durationMs / 1000)
      description = `Build #${opts.buildNumber} — ${secs}s`
    } else {
      description = `Build #${opts.buildNumber}`
    }
  }

  const statusInput: Omit<CommitStatusInput, "token" | "context"> = {
    owner,
    repo,
    sha,
    state,
    ...(targetUrl !== undefined && { targetUrl }),
    ...(description !== undefined && { description }),
  }

  await opts.beforeSend?.()
  try {
    if (provider === "github") {
      await postGitHubStatus(app, statusInput, buildId)
    } else {
      await postGitLabStatus(db, app, statusInput)
    }
    log.info({ sha, state, provider, appId: app.id }, "commit status posted")
  } catch (err) {
    log.warn(
      { err, sha, state, provider, appId: app.id },
      "commit status post failed (non-fatal)"
    )
  }
}

async function postGitHubStatus(
  app: AppForCommitStatus,
  input: Omit<CommitStatusInput, "token" | "context">,
  buildId: string | undefined
): Promise<void> {
  if (!app.github_installation_id) {
    log.debug(
      { appId: app.id },
      "no github_installation_id — skip commit status"
    )
    return
  }
  const access = await getInstallationAccess(app.github_installation_id)
  if (buildId) {
    const publicUrl = app.domain
      ? buildPublicUrl(app.domain, instanceAppEndpoint(app.domain))
      : null
    // Its failure must not hide the build result carried by the check below.
    await syncGitHubDeployment(access, {
      repoFullName: `${input.owner}/${input.repo}`,
      sha: input.sha,
      environment: app.name,
      buildId,
      state: input.state,
      ...(publicUrl && { environmentUrl: publicUrl }),
      ...(input.targetUrl !== undefined && { logUrl: input.targetUrl }),
      ...(input.description !== undefined && {
        description: input.description,
      }),
    }).catch((err) =>
      log.warn({ err, appId: app.id }, "github deployment not recorded")
    )
  }
  // A check run carries a details page; an installation that has not accepted
  // the Checks permission keeps the plain commit status.
  if (
    buildId &&
    (await syncGitHubCheckRun(access, {
      repoFullName: `${input.owner}/${input.repo}`,
      sha: input.sha,
      name: CONTEXT,
      externalId: buildId,
      state: input.state,
      ...(input.targetUrl !== undefined && { detailsUrl: input.targetUrl }),
      ...(input.description !== undefined && { summary: input.description }),
    }))
  ) {
    return
  }
  const ghProvider = getProvider("github")
  await ghProvider.postCommitStatus({
    ...input,
    context: CONTEXT,
    token: access.token,
    apiBaseUrl: access.urls.api,
  })
}

async function postGitLabStatus(
  db: Db,
  app: AppForCommitStatus,
  input: Omit<CommitStatusInput, "token" | "context">
): Promise<void> {
  if (!app.gitlab_credential_user_id) {
    log.debug(
      { appId: app.id },
      "no exact GitLab credential — skip commit status"
    )
    return
  }
  const connection = await resolveGitLabConnection(
    db,
    app.gitlab_credential_user_id
  )
  await connection.provider.postCommitStatus({
    ...input,
    context: CONTEXT,
    token: connection.accessToken,
  })
}
