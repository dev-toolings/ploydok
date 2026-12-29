-- SPDX-License-Identifier: AGPL-3.0-only
CREATE TABLE IF NOT EXISTS "application_projects" (
  "id" text PRIMARY KEY,
  "org_id" text NOT NULL REFERENCES "projects" ("id") ON DELETE CASCADE,
  "name" text NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "application_projects_org_name_idx"
  ON "application_projects" ("org_id", lower("name"));
--> statement-breakpoint
ALTER TABLE "apps" ADD COLUMN IF NOT EXISTS "application_project_id" text
  REFERENCES "application_projects" ("id") ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE "databases" ADD COLUMN IF NOT EXISTS "application_project_id" text
  REFERENCES "application_projects" ("id") ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE "services" ADD COLUMN IF NOT EXISTS "application_project_id" text
  REFERENCES "application_projects" ("id") ON DELETE SET NULL;
