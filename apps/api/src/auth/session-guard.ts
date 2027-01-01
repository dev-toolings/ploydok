// SPDX-License-Identifier: AGPL-3.0-only
import { eq } from "drizzle-orm"
import { sessions, type Db } from "@ploydok/db"

/**
 * Cookie sessions stay valid only while the row exists, belongs to the
 * token subject, is not revoked, and has not expired. requireAuth and the
 * WebSocket upgrade paths share this check so logout takes effect at once.
 */
export async function isActiveSession(
  db: Db,
  userId: string,
  sessionId: string
): Promise<boolean> {
  const sessionRows = await db
    .select({
      id: sessions.id,
      user_id: sessions.user_id,
      revoked_at: sessions.revoked_at,
      expires_at: sessions.expires_at,
    })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1)

  const session = sessionRows[0]
  return Boolean(
    session &&
    session.user_id === userId &&
    session.revoked_at === null &&
    session.expires_at > new Date()
  )
}
