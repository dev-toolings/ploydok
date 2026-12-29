// SPDX-License-Identifier: AGPL-3.0-only
import { sql } from "drizzle-orm"
import {
  check,
  customType,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core"
import { projects } from "./projects"

// A folder inside an organization. It never owns a network or a deployment.
export const application_projects = pgTable(
  "application_projects",
  {
    id: text("id").primaryKey(),
    org_id: text("org_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    created_at: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    uniqueIndex("application_projects_org_name_idx").on(
      t.org_id,
      sql`lower(${t.name})`
    ),
  ]
)

export const applicationProjectId = () =>
  text("application_project_id").references(() => application_projects.id, {
    onDelete: "set null",
  })

// Production is implicit. Existing resources keep their current runtime.
export const application_environments = pgTable(
  "application_environments",
  {
    id: text("id").primaryKey(),
    application_project_id: text("application_project_id")
      .notNull()
      .references(() => application_projects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    created_at: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    uniqueIndex("application_environments_name_idx").on(
      t.application_project_id,
      sql`lower(${t.name})`
    ),
    check(
      "application_environments_name_check",
      sql`length(trim(${t.name})) BETWEEN 1 AND 64 AND lower(trim(${t.name})) <> 'production'`
    ),
  ]
)

export const applicationEnvironmentId = () =>
  text("application_environment_id").references(
    () => application_environments.id,
    { onDelete: "set null" }
  )

const bytea = customType<{ data: Buffer; notNull: false; default: false }>({
  dataType: () => "bytea",
})

export const application_shared_variables = pgTable(
  "application_shared_variables",
  {
    id: text("id").primaryKey(),
    application_project_id: text("application_project_id")
      .notNull()
      .references(() => application_projects.id, { onDelete: "cascade" }),
    environment_id: text("environment_id").references(
      () => application_environments.id,
      { onDelete: "cascade" }
    ),
    scope: text("scope", { enum: ["project", "environment"] }).notNull(),
    key: text("key").notNull(),
    value_enc: bytea("value_enc").notNull(),
    value_nonce: bytea("value_nonce").notNull(),
    updated_at: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    uniqueIndex("application_shared_variables_key_idx").on(
      t.application_project_id,
      t.scope,
      sql`coalesce(${t.environment_id}, '')`,
      t.key
    ),
    check(
      "application_shared_variables_check",
      sql`${t.scope} = 'environment' OR (${t.scope} = 'project' AND ${t.environment_id} IS NULL)`
    ),
  ]
)
