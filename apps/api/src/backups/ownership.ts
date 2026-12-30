// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Proof that a `running` backup row still has a live execution.
 *
 * A manual backup holds the PostgreSQL advisory lock of its row from before the
 * row is visible until its final status is stored. PostgreSQL drops the lock
 * with the connection, so a process that dies cannot keep it. A running row
 * whose lock is free therefore has no owner, whatever its age and whichever
 * process started it. Scheduled backups never show a running row: their row and
 * their result commit together.
 */
import { and, eq, sql } from "drizzle-orm"
import { backups, volume_backups } from "@ploydok/db"
import type { Db } from "@ploydok/db"
import { nanoid } from "nanoid"
import { childLogger } from "../logger"

const log = childLogger("backups.ownership")

interface LockSession {
  tx: Promise<Db>
  users: number
  close: () => void
}

// One connection holds the locks of every manual backup of this process. One
// connection per backup could exhaust the pool the backups themselves need.
const sessions = new WeakMap<Db, LockSession>()

function openSession(db: Db): LockSession {
  let close = () => {}
  const closed = new Promise<void>((resolve) => (close = resolve))
  const tx = new Promise<Db>((resolve, reject) => {
    db.transaction(async (tx) => {
      resolve(tx as unknown as Db)
      await closed
    }).catch((err) => {
      log.warn({ err }, "backup lock session ended")
      reject(err)
    })
  })
  return { tx, users: 0, close }
}

const lockKey = (backupId: string) =>
  sql`hashtextextended(${`backup:run:${backupId}`}, 0)`

/** Run a backup under a new id whose lock is held until `run` settles. */
export async function withBackupOwnership<T>(
  db: Db,
  run: (backupId: string) => Promise<T>
): Promise<T> {
  const backupId = nanoid()
  const session = sessions.get(db) ?? openSession(db)
  sessions.set(db, session)
  session.users++
  try {
    const tx = await session.tx
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${lockKey(backupId)})`)
    return await run(backupId)
  } catch (err) {
    // A broken session must not serve the next backup.
    if (sessions.get(db) === session) sessions.delete(db)
    throw err
  } finally {
    if (--session.users === 0) {
      if (sessions.get(db) === session) sessions.delete(db)
      session.close()
    }
  }
}

/** Mark as failed the running backups whose execution is gone. */
export async function failAbandonedBackups(db: Db): Promise<number> {
  let failed = 0
  for (const table of [backups, volume_backups]) {
    const running = await db
      .select({ id: table.id })
      .from(table)
      .where(eq(table.status, "running"))
    for (const { id } of running) {
      const updated = await db.transaction(async (tx) => {
        const [lock] = await tx.execute<{ locked: boolean }>(
          sql`SELECT pg_try_advisory_xact_lock(${lockKey(id)}) AS locked`
        )
        if (!lock?.locked) return []
        // The owner may have stored its result since the first read.
        return tx
          .update(table)
          .set({
            status: "failed",
            error: "Backup interrupted before completion",
            finished_at: new Date(),
          })
          .where(and(eq(table.id, id), eq(table.status, "running")))
          .returning({ id: table.id })
      })
      failed += updated.length
    }
  }
  if (failed > 0) log.warn({ failed }, "interrupted backups marked as failed")
  return failed
}
