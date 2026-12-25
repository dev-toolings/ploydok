// SPDX-License-Identifier: AGPL-3.0-only
import { index, pgTable, primaryKey, text, timestamp } from "drizzle-orm/pg-core"

/**
 * One row per provider delivery id. `webhook_deliveries` cannot carry this
 * claim: it holds one row per matched app, and none for non-push events.
 */
export const webhook_receipts = pgTable(
  "webhook_receipts",
  {
    provider: text("provider").notNull(),
    delivery_id: text("delivery_id").notNull(),
    event: text("event").notNull(),
    status: text("status", { enum: ["received", "processed", "failed"] })
      .notNull()
      .default("received"),
    error: text("error"),
    received_at: timestamp("received_at", { withTimezone: true, mode: "date" })
      .notNull()
      .$defaultFn(() => new Date()),
    processed_at: timestamp("processed_at", { withTimezone: true, mode: "date" }),
  },
  (t) => [
    primaryKey({
      name: "webhook_receipts_pkey",
      columns: [t.provider, t.delivery_id],
    }),
    index("webhook_receipts_received_idx").on(t.received_at),
  ]
)
