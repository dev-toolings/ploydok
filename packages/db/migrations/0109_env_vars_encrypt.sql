-- SPDX-License-Identifier: AGPL-3.0-only
-- AES-256-GCM at rest for app env vars, matching project_env_vars.
-- Existing plaintext stays in `value` until the Node backfill encrypts it:
-- SQL cannot use MASTER_KEY. Columns stay nullable so a migrate without the
-- key does not lose data; boot retries the backfill.
ALTER TABLE env_vars ADD COLUMN IF NOT EXISTS value_enc bytea;
--> statement-breakpoint
ALTER TABLE env_vars ADD COLUMN IF NOT EXISTS value_nonce bytea;
--> statement-breakpoint
ALTER TABLE env_vars ALTER COLUMN value DROP NOT NULL;
