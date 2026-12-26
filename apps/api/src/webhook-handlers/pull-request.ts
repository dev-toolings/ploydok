// SPDX-License-Identifier: AGPL-3.0-only
import type { Db } from "@ploydok/db"
import { childLogger } from "../logger"
import { listGitHubAppsByRepo } from "@ploydok/db/queries"
import { enqueuePreviewIntent } from "../worker/preview-intents"
import { previewDeploy, previewTeardown } from "../worker/queues"

const log = childLogger("webhook:pull-request")

export interface PullRequestPayload {
  action: string
  pull_request: {
    number: number
    state?: string
    draft?: boolean
    head: {
      sha: string
      // Null once the fork a pull request came from is deleted.
      repo?: { full_name: string } | null
    }
    base?: {
      ref: string
      repo: { full_name: string }
    }
  }
  repository: {
    full_name: string
  }
  installation?: {
    id: number
  }
}

const DEPLOY_ACTIONS = new Set([
  "opened",
  "reopened",
  "synchronize",
  "ready_for_review",
])
const TEARDOWN_ACTIONS = new Set(["closed", "converted_to_draft"])

/**
 * A preview builds the pull request's code with the app's environment, so it
 * is only granted to an open, non-draft pull request whose head lives in the
 * app's own repository and that targets the app's branch. A fork never
 * qualifies: anyone can open one.
 * Rule inspired by openship/packages/platform/src/engine/modules/projects/pull-request-previews.ts.
 */
export function isPreviewEligible(
  pr: PullRequestPayload["pull_request"],
  app: { repo_full_name: string | null; branch: string | null }
): boolean {
  const repo = app.repo_full_name?.toLowerCase()
  if (!repo) return false
  return (
    pr.state === "open" &&
    pr.draft !== true &&
    pr.head.repo?.full_name.toLowerCase() === repo &&
    pr.base?.repo.full_name.toLowerCase() === repo &&
    (!app.branch || pr.base.ref === app.branch) &&
    /^[a-f\d]{40}$/i.test(pr.head.sha)
  )
}

/**
 * Parent domain an app's previews are served under: pr-<n>.<base>. Without an
 * explicit preview domain it falls back to preview.<slug>.
 */
export function previewDomainBase(app: {
  preview_wildcard: string | null
  slug: string
}): string {
  return app.preview_wildcard || `preview.${app.slug}`
}

/**
 * Handle GitHub pull_request webhook events for every GitHub app deployed
 * from the repository.
 */
export async function handlePullRequest(
  db: Db,
  payload: PullRequestPayload,
  deliveryId: string
): Promise<void> {
  const { action, pull_request, repository } = payload
  const prNumber = pull_request.number
  const headSha = pull_request.head.sha
  const repoFullName = repository.full_name

  log.debug(
    { deliveryId, action, prNumber, repoFullName },
    "pull_request event"
  )

  const deploys = DEPLOY_ACTIONS.has(action)
  // `edited` covers a retargeted base branch: it can only end a preview.
  if (!deploys && !TEARDOWN_ACTIONS.has(action) && action !== "edited") {
    log.debug({ action, deliveryId }, "unhandled pull_request action")
    return
  }

  const matchingApps = await listGitHubAppsByRepo(db, repoFullName)
  if (matchingApps.length === 0) {
    log.debug({ repoFullName, deliveryId }, "no app found for repo: skipping")
    return
  }

  for (const app of matchingApps) {
    const eligible = isPreviewEligible(pull_request, app)

    if (deploys && eligible) {
      if (!app.preview_enabled) {
        log.debug(
          { appId: app.id, deliveryId },
          "preview deployments disabled: skipping"
        )
        continue
      }
      log.info(
        { appId: app.id, prNumber, headSha, deliveryId },
        "enqueuing preview deploy"
      )
      const expiresAt = new Date(
        Date.now() + (app.preview_ttl_days ?? 7) * 24 * 60 * 60 * 1000
      )
      const domain = `pr-${prNumber}.${previewDomainBase(app)}`
      await enqueuePreviewIntent(db, previewDeploy, {
        action: "deploy", appId: app.id, prNumber, headSha, domain, expiresAt,
        source: "webhook:pull_request",
      })
      continue
    }

    if (deploys) {
      log.info(
        { appId: app.id, prNumber, deliveryId },
        "pull request not eligible for a preview: skipping"
      )
      continue
    }

    if (action === "edited" && eligible) continue

    log.info(
      { appId: app.id, prNumber, deliveryId },
      "enqueuing preview teardown"
    )
    await enqueuePreviewIntent(db, previewTeardown, {
      action: "teardown", appId: app.id, prNumber, source: "webhook:pull_request",
    })
  }
}
