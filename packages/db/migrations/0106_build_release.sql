-- SPDX-License-Identifier: AGPL-3.0-only
ALTER TABLE builds ADD COLUMN IF NOT EXISTS release jsonb;
--> statement-breakpoint
ALTER TABLE apps ADD COLUMN IF NOT EXISTS current_build_id text;
