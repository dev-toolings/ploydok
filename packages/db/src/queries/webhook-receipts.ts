// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq } from "drizzle-orm"
import type { Db } from "../client"
import { webhook_receipts } from "../schema"

/**
 * Claims a provider delivery id. True on the first delivery, and on the
 * redelivery of one that failed; false while it is being handled or once it
 * succeeded.
 */
export async function claimWebhookReceipt(
  db: Db,
  input: { provider: string; deliveryId: string; event: string }
): Promise<boolean> {
  const inserted = await db
    .insert(webhook_receipts)
    .values({
      provider: input.provider,
      delivery_id: input.deliveryId,
      event: input.event,
    })
    .onConflictDoNothing()
    .returning({ delivery_id: webhook_receipts.delivery_id })
  if (inserted.length > 0) return true

  const retried = await db
    .update(webhook_receipts)
    .set({
      status: "received",
      error: null,
      received_at: new Date(),
      processed_at: null,
    })
    .where(
      and(
        eq(webhook_receipts.provider, input.provider),
        eq(webhook_receipts.delivery_id, input.deliveryId),
        eq(webhook_receipts.status, "failed")
      )
    )
    .returning({ delivery_id: webhook_receipts.delivery_id })
  return retried.length > 0
}

export async function markWebhookReceipt(
  db: Db,
  input: {
    provider: string
    deliveryId: string
    status: "processed" | "failed"
    error?: string
  }
): Promise<void> {
  await db
    .update(webhook_receipts)
    .set({
      status: input.status,
      error: input.error ?? null,
      processed_at: new Date(),
    })
    .where(
      and(
        eq(webhook_receipts.provider, input.provider),
        eq(webhook_receipts.delivery_id, input.deliveryId)
      )
    )
}
