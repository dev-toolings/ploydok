-- SPDX-License-Identifier: AGPL-3.0-only
ALTER TABLE app_cloudflare_cdn
  ADD COLUMN IF NOT EXISTS sync_step text,
  ADD COLUMN IF NOT EXISTS last_purged_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_purge_error text;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS cloudflare_tunnels (
  id text PRIMARY KEY,
  connection_id text NOT NULL REFERENCES cloudflare_connections(id) ON DELETE RESTRICT,
  account_id text NOT NULL,
  name text NOT NULL,
  service_id text UNIQUE REFERENCES services(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (connection_id, name)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS cloudflare_tunnel_routes (
  hostname text PRIMARY KEY,
  tunnel_id text NOT NULL REFERENCES cloudflare_tunnels(id) ON DELETE CASCADE,
  app_id text REFERENCES apps(id) ON DELETE SET NULL,
  zone_id text NOT NULL,
  origin_host text NOT NULL,
  dns_record_id text,
  status text NOT NULL DEFAULT 'pending',
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS cloudflare_tunnel_routes_tunnel_idx
  ON cloudflare_tunnel_routes (tunnel_id);
--> statement-breakpoint
ALTER TABLE backups
  ADD COLUMN IF NOT EXISTS content_sha256 text,
  ADD COLUMN IF NOT EXISTS restore_checked_at timestamptz,
  ADD COLUMN IF NOT EXISTS restore_check_status text;
--> statement-breakpoint
ALTER TABLE volume_backups
  ADD COLUMN IF NOT EXISTS content_sha256 text,
  ADD COLUMN IF NOT EXISTS restore_checked_at timestamptz,
  ADD COLUMN IF NOT EXISTS restore_check_status text;
--> statement-breakpoint
ALTER TABLE storage_destinations
  ADD COLUMN IF NOT EXISTS restore_checked_at timestamptz,
  ADD COLUMN IF NOT EXISTS restore_check_status text;
