// SPDX-License-Identifier: AGPL-3.0-only
import { appDeploymentPath } from "./organizations"
import type { NotificationEvent } from "./notifications"

const BUILD_NOTIFICATION_TYPES = new Set<NotificationEvent["type"]>([
  "build.started",
  "build.succeeded",
  "build.failed",
  "build.cancelled",
  "deploy.status_change",
])

const APP_OVERVIEW_NOTIFICATION_TYPES = new Set<NotificationEvent["type"]>([
  "container.health",
  "deploy.succeeded",
  "deploy.failed",
  "cve.detected",
  "app.autohealed",
  "app.autoheal_failed",
  "image.auto_updated",
])

const ACTIVE_APP_NOTIFICATION_TYPES = new Set<NotificationEvent["type"]>([
  "app.delete.queued",
  "app.stop.queued",
  "app.stopped",
  "app.stop.failed",
])

const PROVIDER_SYNC_TYPES = new Set<NotificationEvent["type"]>([
  "provider.sync.started",
  "provider.sync.completed",
  "provider.sync.failed",
])

export function resolveNotificationHref(
  item: NotificationEvent,
  orgSlug: string | null | undefined
): string | null {
  if (PROVIDER_SYNC_TYPES.has(item.type)) {
    return "/settings/git-providers"
  }

  if (orgSlug && item.type.startsWith("system.")) {
    return `/orgs/${orgSlug}/disk`
  }

  if (!orgSlug || !item.appId) return null

  if (BUILD_NOTIFICATION_TYPES.has(item.type)) {
    return item.buildId
      ? appDeploymentPath(orgSlug, item.appId, item.buildId)
      : `/orgs/${orgSlug}/apps/${item.appId}/deployments`
  }

  if (APP_OVERVIEW_NOTIFICATION_TYPES.has(item.type)) {
    return `/orgs/${orgSlug}/apps/${item.appId}/overview`
  }

  // For a rotation, `appId` carries the database id.
  if (item.type === "db.rotated") {
    return `/orgs/${orgSlug}/databases/${item.appId}`
  }

  // Same here: `appId` carries the cron id.
  if (item.type === "cron.failed" || item.type === "cron.recovered") {
    return `/orgs/${orgSlug}/crons/${item.appId}`
  }

  if (ACTIVE_APP_NOTIFICATION_TYPES.has(item.type)) {
    return `/orgs/${orgSlug}/apps/${item.appId}/settings`
  }

  return null
}
