-- SPDX-License-Identifier: AGPL-3.0-only
-- One row per provider delivery: the claim that makes a webhook idempotent
-- across restarts, and that lets a failed delivery be redelivered.
CREATE TABLE IF NOT EXISTS "webhook_receipts" (
  "provider" text NOT NULL,
  "delivery_id" text NOT NULL,
  "event" text NOT NULL,
  "status" text DEFAULT 'received' NOT NULL,
  "error" text,
  "received_at" timestamp with time zone NOT NULL,
  "processed_at" timestamp with time zone,
  CONSTRAINT "webhook_receipts_pkey" PRIMARY KEY ("provider", "delivery_id")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "webhook_receipts_received_idx" ON "webhook_receipts" USING btree ("received_at");
--> statement-breakpoint
ALTER TABLE "preview_deployments" ADD COLUMN IF NOT EXISTS "pr_comment_id" text;
--> statement-breakpoint
ALTER TABLE "github_app" ADD COLUMN IF NOT EXISTS "base_url" text;
