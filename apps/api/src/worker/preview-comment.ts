// SPDX-License-Identifier: AGPL-3.0-only
import { eq } from "drizzle-orm"
import { apps, type Db } from "@ploydok/db"
import { buildPublicUrl, instanceAppEndpoint } from "../domains/app-domain"
import { getInstallationAccess } from "../github/installation-tokens"
import {
  publishPreviewComment,
  type PreviewCommentState,
} from "../github/pr-comment"

/**
 * Reports a preview's state on its pull request. Never throws; an app without
 * an explicit GitHub installation is skipped.
 */
export async function reportPreviewOnPullRequest(
  db: Db,
  input: {
    appId: string
    prNumber: number
    state: PreviewCommentState
    domain?: string | null
  }
): Promise<void> {
  const [app] = await db
    .select({
      repo_full_name: apps.repo_full_name,
      github_installation_id: apps.github_installation_id,
    })
    .from(apps)
    .where(eq(apps.id, input.appId))
    .limit(1)
    .catch(() => [])
  const installationId = app?.github_installation_id
  if (!app?.repo_full_name || !installationId) return

  await publishPreviewComment(db, {
    previewId: `${input.appId}:pr-${input.prNumber}`,
    repoFullName: app.repo_full_name,
    prNumber: input.prNumber,
    state: input.state,
    ...(input.domain
      ? { url: buildPublicUrl(input.domain, instanceAppEndpoint(input.domain))! }
      : {}),
    access: () => getInstallationAccess(installationId),
  })
}
