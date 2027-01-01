// SPDX-License-Identifier: AGPL-3.0-only
import type { Db } from "@ploydok/db"
import { childLogger } from "../logger"
import { listGitLabAppsByRepo } from "@ploydok/db/queries"
import { enqueuePreviewIntent } from "../worker/preview-intents"
import { previewDeploy, previewTeardown } from "../worker/queues"
import { previewDomainBase } from "./pull-request"

const log = childLogger("webhook:gitlab-merge-request")

export interface GitLabMergeRequestPayload {
  object_kind: string
  project: {
    id: number
    path_with_namespace: string
  }
  object_attributes: {
    iid: number
    action?: string
    state?: string
    draft?: boolean
    work_in_progress?: boolean
    source_branch?: string
    target_branch?: string
    source_project_id?: number
    target_project_id?: number
    last_commit?: { id?: string } | null
    last_commit_id?: string
    source?: { path_with_namespace?: string } | null
    target?: { path_with_namespace?: string } | null
  }
}

const DEPLOY_ACTIONS = new Set(["open", "reopen", "update"])
const TEARDOWN_ACTIONS = new Set(["close", "merge"])

function mergeRequestSha(
  attrs: GitLabMergeRequestPayload["object_attributes"]
): string | null {
  const sha = attrs.last_commit?.id ?? attrs.last_commit_id ?? ""
  return /^[a-f\d]{40}$/i.test(sha) ? sha : null
}

function isDraft(
  attrs: GitLabMergeRequestPayload["object_attributes"]
): boolean {
  return attrs.draft === true || attrs.work_in_progress === true
}

/**
 * Same eligibility rule as GitHub pull requests: same-repository, non-draft,
 * targeting the app branch, with a full commit SHA.
 */
export function isGitLabPreviewEligible(
  payload: GitLabMergeRequestPayload,
  app: { repo_full_name: string | null; branch: string | null }
): boolean {
  const repo = app.repo_full_name?.toLowerCase()
  if (!repo) return false
  const attrs = payload.object_attributes
  const targetRepo = (
    attrs.target?.path_with_namespace ?? payload.project.path_with_namespace
  ).toLowerCase()
  const sourceRepo = (
    attrs.source?.path_with_namespace ?? payload.project.path_with_namespace
  ).toLowerCase()
  const sameProject =
    attrs.source_project_id == null ||
    attrs.target_project_id == null ||
    attrs.source_project_id === attrs.target_project_id
  return (
    attrs.state === "opened" &&
    !isDraft(attrs) &&
    sameProject &&
    sourceRepo === repo &&
    targetRepo === repo &&
    (!app.branch || attrs.target_branch === app.branch) &&
    mergeRequestSha(attrs) !== null
  )
}

export async function handleGitLabMergeRequest(
  db: Db,
  payload: GitLabMergeRequestPayload,
  deliveryId: string
): Promise<void> {
  if (payload.object_kind !== "merge_request") {
    log.warn({ deliveryId }, "event header/body mismatch")
    return
  }

  const attrs = payload.object_attributes
  const action = attrs.action ?? ""
  const mrIid = attrs.iid
  const repoFullName = payload.project.path_with_namespace
  const headSha = mergeRequestSha(attrs)

  log.debug({ deliveryId, action, mrIid, repoFullName }, "merge_request event")

  const deploys = DEPLOY_ACTIONS.has(action)
  if (!deploys && !TEARDOWN_ACTIONS.has(action)) {
    log.debug({ action, deliveryId }, "unhandled merge_request action")
    return
  }

  const matchingApps = await listGitLabAppsByRepo(
    db,
    repoFullName,
    payload.project.id
  )
  if (matchingApps.length === 0) {
    log.debug({ repoFullName, deliveryId }, "no app found for repo: skipping")
    return
  }

  for (const app of matchingApps) {
    const eligible = isGitLabPreviewEligible(payload, app)

    if (deploys && eligible && headSha) {
      if (!app.preview_enabled) {
        log.debug(
          { appId: app.id, deliveryId },
          "preview deployments disabled: skipping"
        )
        continue
      }
      log.info(
        { appId: app.id, mrIid, headSha, deliveryId },
        "enqueuing preview deploy"
      )
      const expiresAt = new Date(
        Date.now() + (app.preview_ttl_days ?? 7) * 24 * 60 * 60 * 1000
      )
      const domain = `mr-${mrIid}.${previewDomainBase(app)}`
      await enqueuePreviewIntent(db, previewDeploy, {
        action: "deploy",
        appId: app.id,
        prNumber: mrIid,
        headSha,
        domain,
        expiresAt,
        source: "webhook:merge_request",
      })
      continue
    }

    if (deploys && eligible) {
      log.info(
        { appId: app.id, mrIid, deliveryId },
        "merge request missing a commit sha: skipping"
      )
      continue
    }

    if (deploys && action === "update" && attrs.state === "opened") {
      log.info(
        { appId: app.id, mrIid, deliveryId },
        "enqueuing preview teardown"
      )
      await enqueuePreviewIntent(db, previewTeardown, {
        action: "teardown",
        appId: app.id,
        prNumber: mrIid,
        source: "webhook:merge_request",
      })
      continue
    }

    if (deploys) {
      log.info(
        { appId: app.id, mrIid, deliveryId },
        "merge request not eligible for a preview: skipping"
      )
      continue
    }

    log.info({ appId: app.id, mrIid, deliveryId }, "enqueuing preview teardown")
    await enqueuePreviewIntent(db, previewTeardown, {
      action: "teardown",
      appId: app.id,
      prNumber: mrIid,
      source: "webhook:merge_request",
    })
  }
}
