-- SPDX-License-Identifier: AGPL-3.0-only
-- NULL selects automatic sizing on this installation's deployment host.
ALTER TABLE "instance_settings"
  ADD COLUMN IF NOT EXISTS "deploy_concurrency" integer
  CONSTRAINT "instance_settings_deploy_concurrency_range"
  CHECK ("deploy_concurrency" BETWEEN 1 AND 16);
