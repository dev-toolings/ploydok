-- SPDX-License-Identifier: AGPL-3.0-only
-- One OAuth application per instance, registered by its administrator.
CREATE TABLE IF NOT EXISTS cloudflare_oauth_client (
  id text PRIMARY KEY,
  client_id text NOT NULL,
  client_secret_enc bytea NOT NULL,
  client_secret_nonce bytea NOT NULL,
  updated_by_user_id text REFERENCES users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
-- One grant per workspace connection. A refresh token is always stored: without
-- it the workspace would silently lose access after a few hours.
CREATE TABLE IF NOT EXISTS cloudflare_oauth_grants (
  connection_id text PRIMARY KEY REFERENCES cloudflare_connections(id) ON DELETE CASCADE,
  client_id text NOT NULL,
  access_token_enc bytea NOT NULL,
  access_token_nonce bytea NOT NULL,
  refresh_token_enc bytea NOT NULL,
  refresh_token_nonce bytea NOT NULL,
  expires_at timestamptz NOT NULL,
  scopes text[] NOT NULL,
  status text NOT NULL DEFAULT 'active',
  granted_by_user_id text REFERENCES users(id) ON DELETE SET NULL,
  granted_at timestamptz NOT NULL DEFAULT now(),
  refreshed_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
-- A workspace connected with OAuth does not need an API token.
ALTER TABLE cloudflare_connections
  ALTER COLUMN api_token_enc DROP NOT NULL,
  ALTER COLUMN api_token_nonce DROP NOT NULL;
