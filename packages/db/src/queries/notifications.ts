// SPDX-License-Identifier: AGPL-3.0-only
import { and, desc, eq, lt } from "drizzle-orm"
import { notifications } from "../schema"
import type { Db } from "../client"

export type NotificationRow = typeof notifications.$inferSelect
export type NotificationInsert = typeof notifications.$inferInsert

/** Stores one in-app event. A second delivery of the same id is a no-op. */
export async function insertNotification(
  db: Db,
  row: NotificationInsert
): Promise<void> {
  await db.insert(notifications).values(row).onConflictDoNothing()
}

/** Newest first. `before` is exclusive, for cursor pagination. */
export async function listNotifications(
  db: Db,
  userId: string,
  opts: { limit: number; before?: Date }
): Promise<Array<NotificationRow>> {
  return db
    .select()
    .from(notifications)
    .where(
      and(
        eq(notifications.user_id, userId),
        opts.before ? lt(notifications.created_at, opts.before) : undefined
      )
    )
    .orderBy(desc(notifications.created_at), desc(notifications.id))
    .limit(opts.limit)
}

export async function deleteNotificationsOlderThan(
  db: Db,
  cutoff: Date
): Promise<void> {
  await db.delete(notifications).where(lt(notifications.created_at, cutoff))
}
