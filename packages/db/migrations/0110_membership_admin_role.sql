-- SPDX-License-Identifier: AGPL-3.0-only
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'memberships_role_check'
  ) THEN
    ALTER TABLE memberships
      ADD CONSTRAINT memberships_role_check
      CHECK (role IN ('owner', 'admin', 'member'));
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'membership_invitations_role_check'
  ) THEN
    ALTER TABLE membership_invitations
      ADD CONSTRAINT membership_invitations_role_check
      CHECK (role IN ('admin', 'member'));
  END IF;
END $$;
