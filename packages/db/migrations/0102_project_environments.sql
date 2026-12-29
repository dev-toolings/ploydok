-- SPDX-License-Identifier: AGPL-3.0-only
-- NULL on an assigned resource is the built-in Production environment.
CREATE TABLE IF NOT EXISTS application_environments (
  id text PRIMARY KEY,
  application_project_id text NOT NULL REFERENCES application_projects(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 64 AND lower(trim(name)) <> 'production'),
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS application_environments_name_idx
  ON application_environments (application_project_id, lower(name));
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS application_shared_variables (
  id text PRIMARY KEY,
  application_project_id text NOT NULL REFERENCES application_projects(id) ON DELETE CASCADE,
  environment_id text REFERENCES application_environments(id) ON DELETE CASCADE,
  scope text NOT NULL CHECK (scope = 'environment' OR (scope = 'project' AND environment_id IS NULL)),
  key text NOT NULL,
  value_enc bytea NOT NULL,
  value_nonce bytea NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS application_shared_variables_key_idx
  ON application_shared_variables (application_project_id, scope, coalesce(environment_id, ''), key);
--> statement-breakpoint
ALTER TABLE "apps" ADD COLUMN IF NOT EXISTS application_environment_id text
  REFERENCES application_environments(id) ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE "databases" ADD COLUMN IF NOT EXISTS application_environment_id text
  REFERENCES application_environments(id) ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE "services" ADD COLUMN IF NOT EXISTS application_environment_id text
  REFERENCES application_environments(id) ON DELETE SET NULL;
