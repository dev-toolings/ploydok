// SPDX-License-Identifier: AGPL-3.0-only
import {
  deleteNotificationsOlderThan,
  insertNotification,
} from "@ploydok/db/queries"
import { IN_APP_EVENT_TYPES } from "@ploydok/shared"
import type { Db } from "@ploydok/db"
import type { EventSink } from "../worker/event-bus"
import { childLogger } from "../logger"

const log = childLogger("notify.in-app-store")

const STORED_TYPES = new Set<string>(IN_APP_EVENT_TYPES)
const USER_CHANNEL_PREFIX = "user:"

export const IN_APP_RETENTION_MS = 30 * 24 * 60 * 60 * 1000
const PRUNE_INTERVAL_MS = 60 * 60 * 1000

/**
 * Durable history for the notification bell: stores each in-app event of a
 * user channel, and drops rows past the retention at most once per hour.
 * Failures are logged; the live event has already been delivered.
 */
export function createInAppStore(
  db: Db,
  now: () => number = Date.now
): EventSink {
  let lastPruneAt = 0

  return (channel, event) => {
    if (!channel.startsWith(USER_CHANNEL_PREFIX)) return
    if (!STORED_TYPES.has(event.type)) return
    const userId = channel.slice(USER_CHANNEL_PREFIX.length)

    insertNotification(db, {
      id: event.id,
      user_id: userId,
      type: event.type,
      message: event.message,
      app_id: event.appId ?? null,
      build_id: event.buildId ?? null,
      data: event.data ?? null,
      created_at: new Date(event.t),
    }).catch((err: unknown) => {
      log.warn({ err, type: event.type, userId }, "failed to store notification")
    })

    const t = now()
    if (t - lastPruneAt < PRUNE_INTERVAL_MS) return
    lastPruneAt = t
    deleteNotificationsOlderThan(db, new Date(t - IN_APP_RETENTION_MS)).catch(
      (err: unknown) => {
        log.warn({ err }, "failed to prune old notifications")
      }
    )
  }
}
