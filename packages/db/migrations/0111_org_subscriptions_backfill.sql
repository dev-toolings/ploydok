-- SPDX-License-Identifier: AGPL-3.0-only
-- Workspaces created before free-plan seeding have no org_subscriptions row.
-- GET /orgs/:slug/billing/current then 404s even though feature checks fall
-- back to the free plan. Insert the missing free rows; leave existing plans.
INSERT INTO org_subscriptions (
  id,
  org_id,
  plan_slug,
  status,
  created_at,
  updated_at
)
SELECT
  'sub_' || id,
  id,
  'free',
  'active',
  NOW(),
  NOW()
FROM projects
ON CONFLICT (org_id) DO NOTHING;
