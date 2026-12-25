// SPDX-License-Identifier: AGPL-3.0-only
import { index, jsonb, pgTable, text, timestamp } from "drizzle-orm/pg-core"
import { users } from "./users"

// In-app notification history. One row per event delivered to a user's bell;
// `id` is the event id, so a re-delivered event never creates a second row.
export const notifications = pgTable(
  "notifications",
  {
    id: text("id").primaryKey(),
    user_id: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    type: text("type").notNull(),
    message: text("message").notNull(),
    app_id: text("app_id"),
    build_id: text("build_id"),
    data: jsonb("data").$type<Record<string, unknown>>(),
    created_at: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull(),
  },
  (t) => [index("notifications_user_created_idx").on(t.user_id, t.created_at)]
)
