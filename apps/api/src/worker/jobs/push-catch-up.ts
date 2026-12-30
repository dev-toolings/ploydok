// SPDX-License-Identifier: AGPL-3.0-only
//
// Push catch-up: GitHub never retries a failed webhook delivery, and an
// instance without a public address receives none. For apps with auto deploy,
// this compares the head of the branch with the commits Ploydok already
// handled, and replays a missed push through the regular push handler, so the
// same filters apply (watched paths, skip directives, coalescing).

import { createHash } from "node:crypto"
import { and, desc, eq, isNotNull, ne } from "drizzle-orm"
import { apps, builds, webhook_deliveries } from "@ploydok/db"
import type { Db } from "@ploydok/db"
import {
  getInstallationAccess,
  type InstallationAccess,
} from "../../github/installation-tokens"
import { requestGitHub } from "../../github/request"
import { childLogger } from "../../logger"
import { handlePushGeneric } from "../../webhook-handlers/push"

const log = childLogger("cron.push-catch-up")

const INTERVAL_MS = 5 * 60_000
// GitHub lists at most 300 files per comparison: beyond, the list is partial.
const MAX_COMPARED_FILES = 300

interface CatchUpApp {
  id: string
  repo_full_name: string | null
  branch: string | null
  github_installation_id: string | null
}

export interface PushCatchUpDeps {
  access?: (installationId: string) => Promise<InstallationAccess>
  request?: typeof requestGitHub
  handlePush?: typeof handlePushGeneric
}

async function lastBuilds(db: Db, appId: string) {
  return db
    .select({ status: builds.status, commit_sha: builds.commit_sha })
    .from(builds)
    .where(eq(builds.app_id, appId))
    .orderBy(desc(builds.created_at))
    .limit(20)
}

async function alreadyHandled(
  db: Db,
  appId: string,
  sha: string
): Promise<boolean> {
  const built = await db
    .select({ id: builds.id })
    .from(builds)
    .where(and(eq(builds.app_id, appId), eq(builds.commit_sha, sha)))
    .limit(1)
  if (built.length > 0) return true
  // A received push was decided on, even when it was skipped. Except for the
  // branch: the app may have been moved to that branch since.
  const received = await db
    .select({ id: webhook_deliveries.id })
    .from(webhook_deliveries)
    .where(
      and(
        eq(webhook_deliveries.app_id, appId),
        eq(webhook_deliveries.commit_sha, sha),
        ne(webhook_deliveries.decision, "skipped_branch")
      )
    )
    .limit(1)
  return received.length > 0
}

/**
 * `seen` holds the unhandled head of each app from the previous pass. A head
 * is only replayed when it is still unhandled one pass later, which leaves the
 * webhook the time to arrive first. Returns the number of replayed pushes.
 */
export async function runPushCatchUpOnce(
  db: Db,
  seen: Map<string, string>,
  deps: PushCatchUpDeps = {}
): Promise<number> {
  const access = deps.access ?? getInstallationAccess
  const request = deps.request ?? requestGitHub
  const handlePush = deps.handlePush ?? handlePushGeneric
  const candidates: CatchUpApp[] = await db
    .select({
      id: apps.id,
      repo_full_name: apps.repo_full_name,
      branch: apps.branch,
      github_installation_id: apps.github_installation_id,
    })
    .from(apps)
    .where(
      and(
        eq(apps.git_provider, "github"),
        eq(apps.auto_deploy_enabled, true),
        isNotNull(apps.repo_full_name),
        isNotNull(apps.branch),
        isNotNull(apps.github_installation_id)
      )
    )

  let replayed = 0
  for (const app of candidates) {
    try {
      const history = await lastBuilds(db, app.id)
      // The first deployment stays a decision of the user, and a running one
      // may not have resolved its commit yet.
      if (
        !history[0] ||
        history[0].status === "pending" ||
        history[0].status === "running"
      )
        continue

      const github = await access(app.github_installation_id!)
      const repo = `/repos/${app.repo_full_name}`
      const head = await request(
        github,
        "GET",
        `${repo}/branches/${encodeURIComponent(app.branch!)}`
      )
      if (head.status !== 200) {
        log.debug({ appId: app.id, status: head.status }, "branch unavailable")
        continue
      }
      const { commit } = head.data as {
        commit: { sha: string; commit: { message: string } }
      }
      if (await alreadyHandled(db, app.id, commit.sha)) {
        seen.delete(app.id)
        continue
      }
      if (seen.get(app.id) !== commit.sha) {
        seen.set(app.id, commit.sha)
        continue
      }

      const base = history.find((build) => build.commit_sha)?.commit_sha
      const compared = base
        ? await request(
            github,
            "GET",
            `${repo}/compare/${base}...${commit.sha}`
          )
        : null
      const files =
        compared?.status === 200
          ? ((compared.data as { files?: { filename: string }[] }).files ?? [])
          : null
      await handlePush(
        db,
        {
          provider: "github",
          appId: app.id,
          repoFullName: app.repo_full_name!,
          branch: app.branch!,
          commitSha: commit.sha,
          commitMessage: commit.commit.message,
          authRef: app.github_installation_id!,
          payloadHash: createHash("sha256")
            .update(`catch-up:${app.id}:${commit.sha}`)
            .digest("hex"),
          // Unknown files let the push through, as for a webhook.
          ...(files && files.length < MAX_COMPARED_FILES
            ? { changedFiles: files.map((file) => file.filename) }
            : {}),
        },
        `catch-up:${commit.sha}`
      )
      seen.delete(app.id)
      replayed++
      log.info({ appId: app.id, commitSha: commit.sha }, "missed push replayed")
    } catch (err) {
      log.warn({ err, appId: app.id }, "push catch-up failed")
    }
  }
  return replayed
}

let timer: ReturnType<typeof setInterval> | null = null
let running = false

export function startPushCatchUpCron(db: Db): void {
  stopPushCatchUpCron()
  const seen = new Map<string, string>()
  timer = setInterval(() => {
    if (running) return
    running = true
    void runPushCatchUpOnce(db, seen)
      .catch((err) => log.warn({ err }, "push catch-up pass failed"))
      .finally(() => {
        running = false
      })
  }, INTERVAL_MS)
}

export function stopPushCatchUpCron(): void {
  if (timer) clearInterval(timer)
  timer = null
}
