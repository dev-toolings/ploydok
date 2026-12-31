// SPDX-License-Identifier: AGPL-3.0-only
import { z } from "zod"

export const NotificationEventEnum = z.enum([
  "build.started",
  "build.succeeded",
  "build.failed",
  "deploy.succeeded",
  "deploy.failed",
  "webhook.rotated",
  "db.rotated",
  "backup.succeeded",
  "backup.failed",
  "backup.stale",
  "cron.failed",
  "cron.recovered",
  "cve.detected",
  "app.autohealed",
  "app.autoheal_failed",
  "image.auto_updated",
])
export type NotificationEvent = z.infer<typeof NotificationEventEnum>

// Events the in-app bell and its history carry: the ones only the app
// publishes, plus every event that can be sent to a notification channel.
export const IN_APP_EVENT_TYPES = [
  "build.started",
  "build.succeeded",
  "build.failed",
  "build.cancelled",
  "deploy.status_change",
  "container.health",
  "provider.sync.started",
  "provider.sync.completed",
  "provider.sync.failed",
  "app.delete.queued",
  "app.deleted",
  "app.delete.failed",
  "app.stop.queued",
  "app.stopped",
  "app.stop.failed",
  "deploy.succeeded",
  "deploy.failed",
  "webhook.rotated",
  "db.rotated",
  "backup.succeeded",
  "backup.failed",
  "backup.stale",
  "cron.failed",
  "cron.recovered",
  "cve.detected",
  "app.autohealed",
  "app.autoheal_failed",
  "image.auto_updated",
  // The platform itself, for instance administrators only.
  "system.cleanup.completed",
  "system.cleanup.failed",
  "system.disk.pressure",
  "system.builds.blocked",
] as const satisfies ReadonlyArray<NotificationEvent | `${string}.${string}`>
export type InAppEventType = (typeof IN_APP_EVENT_TYPES)[number]

// Steps of a work in progress: its outcome follows as an event of its own.
const PROGRESS_EVENT_TYPES: ReadonlySet<string> = new Set<InAppEventType>([
  "build.started",
  "deploy.status_change",
  "provider.sync.started",
  "app.delete.queued",
  "app.stop.queued",
])

/**
 * The inbox keeps outcomes, the bell and the history keep every step. Every
 * restart or deployment replaces containers, so those changes are noise. A
 * database that stops is not: nothing else reports it.
 */
export function isInboxEvent(event: {
  type: string
  data?: Record<string, unknown> | null
}): boolean {
  if (event.type !== "container.health")
    return !PROGRESS_EVENT_TYPES.has(event.type)
  const container = event.data?.container as
    | { kind?: unknown; status?: unknown }
    | undefined
  return container?.kind === "database" && container.status !== "running"
}

// ── Per-kind config schemas ──────────────────────────────────────────────────

export const DiscordConfigSchema = z.object({
  kind: z.literal("discord"),
  webhook_url: z.string().url(),
})
export type DiscordConfig = z.infer<typeof DiscordConfigSchema>

export const SlackConfigSchema = z.object({
  kind: z.literal("slack"),
  webhook_url: z.string().url(),
})
export type SlackConfig = z.infer<typeof SlackConfigSchema>

export const TelegramConfigSchema = z.object({
  kind: z.literal("telegram"),
  bot_token: z.string().min(1),
  chat_id: z.string().min(1),
})
export type TelegramConfig = z.infer<typeof TelegramConfigSchema>

export const WhatsAppConfigSchema = z.object({
  kind: z.literal("whatsapp"),
  provider: z.enum(["twilio", "meta_cloud"]),
  account_sid: z.string().optional(),
  auth_token: z.string().optional(),
  phone_from: z.string().optional(),
  phone_to: z.string().optional(),
})
export type WhatsAppConfig = z.infer<typeof WhatsAppConfigSchema>

export const EmailConfigSchema = z.object({
  kind: z.literal("email"),
  to: z.string().email(),
})
export type EmailConfig = z.infer<typeof EmailConfigSchema>

// ── Discriminated union ──────────────────────────────────────────────────────

export const NotificationConfigSchema = z.discriminatedUnion("kind", [
  DiscordConfigSchema,
  SlackConfigSchema,
  TelegramConfigSchema,
  WhatsAppConfigSchema,
  EmailConfigSchema,
])
export type NotificationConfig = z.infer<typeof NotificationConfigSchema>

// ── Channel shape (as stored/returned by API) ────────────────────────────────

export const NotificationChannelSchema = z.object({
  id: z.string(),
  owner_id: z.string(),
  project_id: z.string().nullable(),
  kind: z.enum(["discord", "slack", "telegram", "whatsapp", "email"]),
  name: z.string(),
  config: NotificationConfigSchema,
  events: z.array(NotificationEventEnum),
  enabled: z.boolean(),
  last_error: z.string().nullable(),
  last_sent_at: z.string().nullable(),
  created_at: z.string(),
})
export type NotificationChannel = z.infer<typeof NotificationChannelSchema>
