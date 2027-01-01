-- SPDX-License-Identifier: AGPL-3.0-only
ALTER TABLE cloudflare_tunnels ADD COLUMN IF NOT EXISTS installing_at timestamptz;
--> statement-breakpoint
ALTER TABLE cloudflare_tunnels ADD COLUMN IF NOT EXISTS last_install_error text;
--> statement-breakpoint
ALTER TABLE cloudflare_tunnels DROP CONSTRAINT IF EXISTS cloudflare_tunnels_connection_id_name_key;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS cloudflare_tunnels_connection_name_live_idx
  ON cloudflare_tunnels (connection_id, name)
  WHERE deleting_at IS NULL;
