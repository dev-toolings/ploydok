// SPDX-License-Identifier: AGPL-3.0-only
import { eq, and } from "drizzle-orm"
import { nanoid } from "nanoid"
import { apps, builds } from "@ploydok/db"
import type { Db } from "@ploydok/db"
import type { ParsedPushEvent } from "@ploydok/shared"
import { childLogger } from "../logger"
import { deployQueue } from "../worker/queues"
import { enqueueWithDbRow } from "../worker/queue-enqueue"
import { filterPushEvent, matchesTagPattern } from "../webhooks/filters"
import { insertDelivery, markDeliveryCoalesced } from "../webhooks/deliveries"
import { resolveCoalesceJobId } from "../webhooks/coalescing"
import {
  findRecentEnqueuedDeliveryByApp,
  countDeliveriesByApp,
} from "@ploydok/db/queries"

/**
 * Wave-2 contract: every deploy.requested job must reference a `builds`
 * row (the worker `claimQueuedRow`s it). Pre-create the row here so the
 * webhook handler hands the worker a buildId instead of the legacy
 * `{appId, commitSha}` payload (which the worker drops as unauthorized).
 */
const log = childLogger("webhook.push")

/**
 * Provider-agnostic push handler: matches apps by (provider, repo_full_name)
 * then applies the filter chain and enqueues via BullMQ with coalescing.
 *
 * The `authRef` field on `ParsedPushEvent` carries provider-specific auth context:
 * - GitHub: the installation_id (number → string)
 * - GitLab: the user_id (owner of the OAuth token used for clone)
 */
export async function handlePushGeneric(
  db: Db,
  event: ParsedPushEvent & {
    changedFiles?: string[]
    payloadHash?: string
    rawBody?: Buffer
    /** Limits the push to one app of the repository (missed push replay). */
    appId?: string
  },
  deliveryId: string
): Promise<void> {
  log.info(
    {
      provider: event.provider,
      repoFullName: event.repoFullName,
      branch: event.branch,
      commitSha: event.commitSha,
      deliveryId,
    },
    "push event received"
  )

  // Deleting a branch or a tag sends no commit (GitLab) or a null one (GitHub).
  if (!event.commitSha || /^0+$/.test(event.commitSha)) {
    log.debug({ ref: event.ref, deliveryId }, "ref deleted, nothing to deploy")
    return
  }

  const matchingApps = await db
    .select({
      id: apps.id,
      auto_deploy_enabled: apps.auto_deploy_enabled,
      branch: apps.branch,
      watch_paths: apps.watch_paths,
      coalesce_pushes: apps.coalesce_pushes,
      deploy_on_tag: apps.deploy_on_tag,
      tag_pattern: apps.tag_pattern,
    })
    .from(apps)
    .where(
      and(
        eq(apps.git_provider, event.provider),
        eq(apps.repo_full_name, event.repoFullName),
        event.appId ? eq(apps.id, event.appId) : undefined
      )
    )

  if (matchingApps.length === 0) {
    log.debug(
      { provider: event.provider, repoFullName: event.repoFullName },
      "no apps matched — skipping"
    )
    if (event.payloadHash) {
      await insertDelivery(
        db,
        {
          provider: event.provider,
          event: "push",
          ref: event.branch,
          commit_sha: event.commitSha,
          commit_message: event.commitMessage,
          signature_valid: true,
          decision: "skipped_unknown_app",
          decision_reason: "no app matched repo+provider",
          payload_hash: event.payloadHash,
        },
        event.rawBody
      )
    }
    return
  }

  // Detect tag pushes (refs/tags/*) and route to tag-specific logic
  const isTagPush = event.ref?.startsWith("refs/tags/")
  const tagName = isTagPush
    ? event.ref!.replace(/^refs\/tags\//, "")
    : undefined

  for (const app of matchingApps) {
    const baseDeliveryRow = {
      app_id: app.id,
      provider: event.provider as "github" | "gitlab",
      delivery_external_id: deliveryId,
      event: "push",
      ref: event.ref ?? event.branch,
      commit_sha: event.commitSha,
      commit_message: event.commitMessage,
      signature_valid: true,
      payload_hash: event.payloadHash ?? "",
    }

    if (isTagPush && tagName !== undefined) {
      // Tag push path
      if (!app.deploy_on_tag) {
        log.debug(
          { appId: app.id, tagName },
          "tag push — deploy_on_tag=false, skipping"
        )
        await insertDelivery(
          db,
          {
            ...baseDeliveryRow,
            decision: "skipped_tag_disabled",
            decision_reason: "deploy_on_tag=false",
          },
          event.rawBody
        )
        continue
      }

      if (!matchesTagPattern(tagName, app.tag_pattern)) {
        log.debug(
          { appId: app.id, tagName, pattern: app.tag_pattern },
          "tag push — pattern mismatch, skipping"
        )
        await insertDelivery(
          db,
          {
            ...baseDeliveryRow,
            decision: "skipped_tag_pattern",
            decision_reason: `tag "${tagName}" does not match pattern "${app.tag_pattern}"`,
          },
          event.rawBody
        )
        continue
      }

      // Persist tag metadata on the build; the outbox carries only buildId.
      const accepted = await enqueueWithDbRow({
        db,
        queue: deployQueue,
        jobName: "deploy.requested",
        insertRow: async (tx) => {
          await insertDelivery(
            tx,
            {
              ...baseDeliveryRow,
              decision: "enqueued",
              decision_reason: "tag push accepted",
            },
            event.rawBody
          )
          return tx
            .insert(builds)
            .values({
              id: nanoid(),
              app_id: app.id,
              status: "pending",
              commit_sha: event.commitSha,
              commit_message: event.commitMessage,
              image_tag: tagName,
              source: "auto:tag",
            })
            .returning()
            .then((rows: (typeof builds.$inferSelect)[]) => rows[0]!)
        },
        buildPayload: (row) => ({ buildId: row.id }),
      })
      const buildId = accepted.row.id
      const jobId = accepted.jobId

      log.info(
        { appId: app.id, buildId, tagName, commitSha: event.commitSha, jobId },
        "tag deploy.requested enqueued"
      )
      continue
    }

    // Branch push path
    const filterEventArgs: Parameters<typeof filterPushEvent>[1] = {
      branch: event.branch,
      commitMessage: event.commitMessage,
    }
    if (event.changedFiles) filterEventArgs.changedFiles = event.changedFiles
    const filterResult = filterPushEvent(app, filterEventArgs)

    if (filterResult.decision !== "enqueued") {
      log.debug(
        {
          appId: app.id,
          decision: filterResult.decision,
          reason: filterResult.reason,
        },
        "push filtered"
      )
      await insertDelivery(
        db,
        {
          ...baseDeliveryRow,
          decision: filterResult.decision,
          decision_reason: filterResult.reason,
        },
        event.rawBody
      )
      continue
    }

    // Resolve BullMQ jobId (with optional coalescing)
    const existingJob = app.coalesce_pushes
      ? await deployQueue.getJob(`deploy:${app.id}:${event.branch}`)
      : null

    const existingJobState = existingJob
      ? await existingJob.getState()
      : undefined

    const deliveryCount =
      app.coalesce_pushes && existingJobState === "active"
        ? await countDeliveriesByApp(db, app.id)
        : undefined

    const {
      jobId: coalescedJobId,
      shouldDropExisting,
      dropReason,
    } = resolveCoalesceJobId({
      coalesce: app.coalesce_pushes,
      appId: app.id,
      branch: event.branch,
      existingJobState,
      deliveryCount,
    })

    if (shouldDropExisting && existingJob) {
      await existingJob.remove()
      if (dropReason === "superseded_waiting") {
        // Real coalescing: a waiting/delayed job was superseded by a newer
        // push. Mark the prior delivery row coalesced so the UI reflects it.
        log.info(
          {
            event: "webhook.coalesced",
            app_id: app.id,
            dropped_job_id: coalescedJobId,
            reason: "newer push supersedes",
          },
          "coalesced waiting deploy job"
        )
        const recentDelivery = await findRecentEnqueuedDeliveryByApp(db, app.id)
        if (recentDelivery) {
          await markDeliveryCoalesced(db, recentDelivery.id)
        }
      } else {
        // Stale completed/failed job from a previous deploy still sitting in
        // Redis (BullMQ keeps last 100 completed). Silent cleanup — no
        // markDeliveryCoalesced (the prior delivery actually completed,
        // tagging it "coalesced" would be a lie).
        log.debug(
          {
            event: "webhook.stale_job_cleanup",
            app_id: app.id,
            dropped_job_id: coalescedJobId,
            dropReason,
            existingJobState,
          },
          "removed stale deploy job from queue before re-enqueue"
        )
      }
    }

    // Insert the delivery record
    const accepted = await enqueueWithDbRow({
      db,
      queue: deployQueue,
      jobName: "deploy.requested",
      insertRow: async (tx) => {
        await insertDelivery(
          tx,
          {
            ...baseDeliveryRow,
            decision: "enqueued",
            decision_reason: filterResult.reason,
          },
          event.rawBody
        )
        return tx
          .insert(builds)
          .values({
            id: nanoid(),
            app_id: app.id,
            status: "pending",
            commit_sha: event.commitSha,
            commit_message: event.commitMessage,
            source:
              event.provider === "github" ? "webhook:github" : "webhook:gitlab",
          })
          .returning()
          .then((rows: (typeof builds.$inferSelect)[]) => rows[0]!)
      },
      buildPayload: (row) => ({ buildId: row.id }),
    })
    const buildId = accepted.row.id
    const jobId = accepted.jobId

    log.info(
      {
        appId: app.id,
        buildId,
        commitSha: event.commitSha,
        jobId,
        coalesced: app.coalesce_pushes,
      },
      "deploy.requested enqueued"
    )
  }
}
