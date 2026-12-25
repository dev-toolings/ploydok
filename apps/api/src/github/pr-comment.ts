// SPDX-License-Identifier: AGPL-3.0-only
import type { Db } from "@ploydok/db"
import {
  getPreviewDeployment,
  updatePreviewDeployment,
} from "@ploydok/db/queries"
import { childLogger } from "../logger"
import type { InstallationAccess } from "./installation-tokens"
import { requestGitHub } from "./request"

const log = childLogger("github.pr-comment")

export type PreviewCommentState = "building" | "running" | "failed" | "removed"

const MESSAGES: Record<PreviewCommentState, string> = {
  building: "Preview is deploying.",
  running: "Preview is ready.",
  failed: "Preview deployment failed.",
  removed: "Preview environment removed.",
}

// A marker scan stops here; a pull request with more comments than this gets
// a second comment at worst.
const MAX_COMMENT_PAGES = 10

function marker(previewId: string): string {
  return `<!-- ploydok-preview:${previewId} -->`
}

export function previewCommentBody(
  previewId: string,
  state: PreviewCommentState,
  url?: string
): string {
  const link = state === "running" && url ? `\n\n[Open preview](${url})` : ""
  return `${marker(previewId)}\n**Ploydok preview**\n\n${MESSAGES[state]}${link}`
}

export interface PublishPreviewCommentInput {
  previewId: string
  repoFullName: string
  prNumber: number
  state: PreviewCommentState
  url?: string
  access: () => Promise<InstallationAccess>
}

/**
 * Keeps one comment per preview on its pull request, edited on every state
 * change. Never throws: a comment GitHub refuses (an App that has not been
 * granted pull request write access yet) must not fail the preview itself.
 * Idea inspired by openship/packages/platform/src/engine/modules/projects/pull-request-previews.ts.
 */
export async function publishPreviewComment(
  db: Db,
  input: PublishPreviewCommentInput
): Promise<void> {
  try {
    const preview = await getPreviewDeployment(db, input.previewId)
    if (!preview) return
    let commentId = preview.pr_comment_id
    // Every closed pull request of the repository is torn down, most of them
    // without ever having had a preview: those get no comment.
    if (input.state === "removed" && !commentId) return

    const access = await input.access()
    const repo = `/repos/${input.repoFullName}`
    const body = previewCommentBody(input.previewId, input.state, input.url)

    if (!commentId) {
      // Recover a comment whose id was never saved (response lost after the
      // POST) instead of posting a second one.
      commentId = await findComment(access, repo, input)
    }

    if (commentId) {
      const { status } = await requestGitHub(
        access,
        "PATCH",
        `${repo}/issues/comments/${commentId}`,
        { body }
      )
      if (status === 404) commentId = null
      else if (status >= 300) throw new Error(`comment update returned ${status}`)
    }

    if (!commentId) {
      const { status, data } = await requestGitHub(
        access,
        "POST",
        `${repo}/issues/${input.prNumber}/comments`,
        { body }
      )
      const id = (data as { id?: unknown } | null)?.id
      if (status !== 201 || typeof id !== "number") {
        throw new Error(`comment creation returned ${status}`)
      }
      commentId = String(id)
    }

    if (commentId !== preview.pr_comment_id) {
      await updatePreviewDeployment(db, input.previewId, {
        pr_comment_id: commentId,
      })
    }
  } catch (err) {
    log.warn(
      { err, previewId: input.previewId, state: input.state },
      "preview comment not published (non-fatal)"
    )
  }
}

async function findComment(
  access: InstallationAccess,
  repo: string,
  input: PublishPreviewCommentInput
): Promise<string | null> {
  const prefix = marker(input.previewId)
  for (let page = 1; page <= MAX_COMMENT_PAGES; page++) {
    const { status, data } = await requestGitHub(
      access,
      "GET",
      `${repo}/issues/${input.prNumber}/comments?per_page=100&page=${page}`
    )
    if (status !== 200 || !Array.isArray(data)) {
      throw new Error(`comment listing returned ${status}`)
    }
    const found = (data as { id: number; body?: string }[]).find((comment) =>
      comment.body?.startsWith(prefix)
    )
    if (found) return String(found.id)
    if (data.length < 100) break
  }
  return null
}
