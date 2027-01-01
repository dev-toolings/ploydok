// SPDX-License-Identifier: AGPL-3.0-only
import type { TFunction } from "i18next"
import type { AuditActor, AuditTarget } from "@ploydok/shared"

export const KNOWN_ACTION_PREFIXES = [
  "app.",
  "secret.",
  "webhook.",
  "image.",
  "service.",
  "database.",
  "github.",
  "cloudflare.",
  "mcp.",
  "audit.",
] as const

export const KNOWN_TARGET_TYPES = [
  "app",
  "secret",
  "service",
  "database",
  "organization",
  "github_installation",
  "github_app",
  "api_token",
  "user",
  "cloudflare_connection",
  "cloudflare_oauth_client",
] as const

const KNOWN_ACTION_I18N_KEYS: Record<string, string> = {
  "secret.created": "audit.actions.secretCreated",
  "secret.updated": "audit.actions.secretUpdated",
  "secret.deleted": "audit.actions.secretDeleted",
  "secret.revealed": "audit.actions.secretRevealed",
  "secret.imported": "audit.actions.secretImported",
  "secret.synced": "audit.actions.secretSynced",
  "secret.exported": "audit.actions.secretExported",
  "webhook.replayed": "audit.actions.webhookReplayed",
  "webhook.redelivered": "audit.actions.webhookRedelivered",
  "image.auto_updated": "audit.actions.imageAutoUpdated",
  "app.files.list": "audit.actions.appFilesList",
  "app.files.read": "audit.actions.appFilesRead",
  "app.exec.start": "audit.actions.appExecStart",
  "app.exec.command": "audit.actions.appExecCommand",
  "app.exec.output": "audit.actions.appExecOutput",
  "service.secrets.revealed": "audit.actions.serviceSecretsRevealed",
  "database.restore.rejected": "audit.actions.databaseRestoreRejected",
  "2fa.verified": "audit.actions.twoFaVerified",
  "totp.locked": "audit.actions.totpLocked",
  "api_token.used": "audit.actions.apiTokenUsed",
  "mcp.tool_called": "audit.actions.mcpToolCalled",
  "github.webhook.activated": "audit.actions.githubWebhookActivated",
  "github.installation.claimed": "audit.actions.githubInstallationClaimed",
  "github.installation.granted": "audit.actions.githubInstallationGranted",
  "github.installation.revoked": "audit.actions.githubInstallationRevoked",
  "cloudflare.connected": "audit.actions.cloudflareConnected",
  "cloudflare.disconnected": "audit.actions.cloudflareDisconnected",
  "cloudflare.oauth_client_saved": "audit.actions.cloudflareOauthClientSaved",
  "cloudflare.oauth_client_removed":
    "audit.actions.cloudflareOauthClientRemoved",
  "audit.exported": "audit.actions.auditExported",
}

const KNOWN_ACTION_PREFIX_I18N_KEYS: Record<string, string> = {
  "app.": "audit.categories.app",
  "secret.": "audit.categories.secret",
  "webhook.": "audit.categories.webhook",
  "image.": "audit.categories.image",
  "service.": "audit.categories.service",
  "database.": "audit.categories.database",
  "github.": "audit.categories.github",
  "cloudflare.": "audit.categories.cloudflare",
  "mcp.": "audit.categories.mcp",
  "audit.": "audit.categories.audit",
}

const KNOWN_TARGET_TYPE_I18N_KEYS: Record<string, string> = {
  app: "audit.targets.app",
  secret: "audit.targets.secret",
  service: "audit.targets.service",
  database: "audit.targets.database",
  organization: "audit.targets.organization",
  github_installation: "audit.targets.github_installation",
  github_app: "audit.targets.github_app",
  api_token: "audit.targets.api_token",
  user: "audit.targets.user",
  cloudflare_connection: "audit.targets.cloudflare_connection",
  cloudflare_oauth_client: "audit.targets.cloudflare_oauth_client",
  webhook: "audit.targets.webhook",
}

function humanizeToken(raw: string): string {
  const cleaned = raw.replace(/[._]+/g, " ").trim()
  if (!cleaned) return raw
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1)
}

export function getAuditActionLabel(action: string, t: TFunction): string {
  const key = KNOWN_ACTION_I18N_KEYS[action]
  if (key) return t(key)
  return humanizeToken(action)
}

export function getAuditActionPrefixLabel(
  prefix: string,
  t: TFunction
): string {
  const key = KNOWN_ACTION_PREFIX_I18N_KEYS[prefix]
  if (key) return t(key)
  return humanizeToken(prefix)
}

export function getAuditTargetTypeLabel(
  targetType: string,
  t: TFunction
): string {
  const key = KNOWN_TARGET_TYPE_I18N_KEYS[targetType]
  if (key) return t(key)
  return humanizeToken(targetType)
}

export function getAuditTargetUrl(
  orgSlug: string,
  target: AuditTarget | undefined,
  fallbackType: string,
  fallbackId: string
): string | null {
  if (target && !target.exists) return null

  const type = target?.type ?? fallbackType
  const id = target?.id ?? fallbackId
  if (!orgSlug) return null

  const encodedOrg = encodeURIComponent(orgSlug)
  const encodedId = encodeURIComponent(id)

  switch (type) {
    case "app":
    case "secret":
      return id ? `/orgs/${encodedOrg}/apps/${encodedId}` : null
    case "service":
      return id ? `/orgs/${encodedOrg}/services/${encodedId}` : null
    case "database":
      return id ? `/orgs/${encodedOrg}/databases/${encodedId}` : null
    case "cloudflare_connection":
      return `/orgs/${encodedOrg}/cloudflare`
    case "github_installation":
      return `/orgs/${encodedOrg}/settings/github`
    case "github_app":
      return "/settings/git-providers"
    case "api_token":
      return "/settings/access-tokens"
    case "cloudflare_oauth_client":
      return `/orgs/${encodedOrg}/cloudflare`
    case "user":
      return `/orgs/${encodedOrg}/members`
    default:
      return null
  }
}

export function formatExactTimestamp(
  date: Date,
  locale: string
): { local: string; utc: string; tz: string } {
  const d = date instanceof Date ? date : new Date(date)
  const localFormatter = new Intl.DateTimeFormat(locale || "en", {
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    timeZoneName: "short",
  })

  const local = localFormatter.format(d)
  const tzPart = localFormatter
    .formatToParts(d)
    .find((part) => part.type === "timeZoneName")?.value
  const tz = tzPart ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC"
  const utc = `${d.toISOString().slice(0, 19).replace("T", " ")} UTC`

  return { local, utc, tz }
}

export function formatRelativeTime(
  date: Date,
  t: TFunction,
  now: Date = new Date()
): string {
  const d = date instanceof Date ? date : new Date(date)
  const diffMs = Math.max(0, now.getTime() - d.getTime())
  const diffSecs = Math.floor(diffMs / 1000)
  const diffMins = Math.floor(diffSecs / 60)
  const diffHours = Math.floor(diffMins / 60)
  const diffDays = Math.floor(diffHours / 24)
  const diffWeeks = Math.floor(diffDays / 7)
  const diffMonths = Math.floor(diffDays / 30)
  const diffYears = Math.floor(diffDays / 365)

  if (diffSecs < 10) return t("common:relative.justNow")
  if (diffSecs < 60) return t("common:relative.secondsAgo", { count: diffSecs })
  if (diffMins < 60) return t("common:relative.minutesAgo", { count: diffMins })
  if (diffHours < 24) return t("common:relative.hoursAgo", { count: diffHours })
  if (diffDays < 7) return t("common:relative.daysAgo", { count: diffDays })
  if (diffDays < 30) return t("common:relative.weeksAgo", { count: diffWeeks })
  if (diffDays < 365)
    return t("common:relative.monthsAgo", { count: diffMonths })
  return t("common:relative.yearsAgo", { count: diffYears })
}

export function getActorInitials(actor: AuditActor | null): string {
  if (!actor) return "SY"
  const name = actor.name?.trim()
  if (name) {
    const parts = name.split(/\s+/).filter(Boolean)
    if (parts.length >= 2) {
      return `${parts[0][0]}${parts[1][0]}`.toUpperCase()
    }
    return name.slice(0, 2).toUpperCase()
  }
  const emailLocal = actor.email.split("@")[0]?.trim() ?? ""
  if (emailLocal.length >= 2) {
    return emailLocal.slice(0, 2).toUpperCase()
  }
  return emailLocal ? emailLocal.toUpperCase() : "?"
}
