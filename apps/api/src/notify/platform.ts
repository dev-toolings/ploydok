// SPDX-License-Identifier: AGPL-3.0-only
import { listInstanceAdminIds } from "@ploydok/db/queries"
import type { Db } from "@ploydok/db"
import type { InAppEventType } from "@ploydok/shared"
import { childLogger } from "../logger"
import { eventBus } from "../worker/event-bus"

const log = childLogger("notify.platform")

export type PlatformEventType = Extract<InAppEventType, `system.${string}`>

/**
 * Tells the instance administrators what the platform did on its own. The web
 * app words the event from `data`, in the reader's language; `message` is the
 * fallback. A failure here never fails the work being reported.
 */
export async function notifyPlatform(
  db: Db,
  type: PlatformEventType,
  message: string,
  data: Record<string, string | number>
): Promise<void> {
  try {
    for (const id of await listInstanceAdminIds(db)) {
      eventBus.publish(`user:${id}`, { type, message, data })
    }
  } catch (err) {
    log.warn({ err, type }, "platform notification failed")
  }
}
