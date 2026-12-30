-- SPDX-License-Identifier: AGPL-3.0-only
ALTER TABLE scheduled_jobs
  ADD COLUMN IF NOT EXISTS timezone text NOT NULL DEFAULT 'UTC',
  ADD COLUMN IF NOT EXISTS grace_seconds integer NOT NULL DEFAULT 300,
  ADD COLUMN IF NOT EXISTS failure_threshold integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS recovery_threshold integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS incident_open boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS failure_streak integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS success_streak integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE scheduled_job_runs
  ADD COLUMN IF NOT EXISTS scheduled_for timestamptz,
  ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'tick';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS scheduled_job_runs_job_started_idx
  ON scheduled_job_runs (job_id, started_at DESC);
