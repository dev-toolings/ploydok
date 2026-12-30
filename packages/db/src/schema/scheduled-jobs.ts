// SPDX-License-Identifier: AGPL-3.0-only
import {
  pgTable,
  text,
  integer,
  boolean,
  timestamp,
  jsonb,
} from "drizzle-orm/pg-core"
import { projects } from "./projects"
import { apps } from "./apps"

export const scheduled_jobs = pgTable("scheduled_jobs", {
  id: text("id").primaryKey(),
  org_id: text("org_id")
    .notNull()
    .references(() => projects.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  schedule_cron: text("schedule_cron").notNull(),
  timezone: text("timezone").notNull().default("UTC"),
  kind: text("kind", { enum: ["app_exec", "container_run"] }).notNull(),
  app_id: text("app_id").references(() => apps.id, { onDelete: "cascade" }),
  image: text("image"),
  command: text("command").array(),
  env: jsonb("env").notNull().default({}),
  timeout_seconds: integer("timeout_seconds").notNull().default(300),
  /** How late a run may start before it counts as missed. */
  grace_seconds: integer("grace_seconds").notNull().default(300),
  /** Consecutive failures that open an incident, successes that close it. */
  failure_threshold: integer("failure_threshold").notNull().default(1),
  recovery_threshold: integer("recovery_threshold").notNull().default(1),
  incident_open: boolean("incident_open").notNull().default(false),
  failure_streak: integer("failure_streak").notNull().default(0),
  success_streak: integer("success_streak").notNull().default(0),
  enabled: boolean("enabled").notNull().default(true),
  last_run_at: timestamp("last_run_at", { withTimezone: true, mode: "date" }),
  last_run_status: text("last_run_status", {
    enum: ["succeeded", "failed", "timeout", "missed", "running"],
  }),
  next_run_at: timestamp("next_run_at", { withTimezone: true, mode: "date" }),
  created_at: timestamp("created_at", { withTimezone: true, mode: "date" })
    .notNull()
    .$defaultFn(() => new Date()),
  updated_at: timestamp("updated_at", { withTimezone: true, mode: "date" })
    .notNull()
    .$defaultFn(() => new Date()),
})

export type ScheduledJobRow = typeof scheduled_jobs.$inferSelect
export type ScheduledJobInsert = typeof scheduled_jobs.$inferInsert
