-- SPDX-License-Identifier: AGPL-3.0-only
ALTER TABLE cloudflare_tunnels ADD COLUMN IF NOT EXISTS deleting_at timestamptz;
