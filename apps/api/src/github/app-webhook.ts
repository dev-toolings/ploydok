// SPDX-License-Identifier: AGPL-3.0-only
import { randomBytes } from "node:crypto"
import type { Db } from "@ploydok/db"
import {
  getGitHubAppConfigForInstallation,
  insertAuditEntry,
  setGitHubAppWebhookSecret,
  type GitHubAppRow,
} from "@ploydok/db/queries"
import {
  GITHUB_WEBHOOK_EVENTS,
  type GitHubAppWebhook,
  type GitHubHookDelivery,
  type GitHubSourceStatus,
} from "@ploydok/shared"
import { encryptField } from "./app-credentials"
import { getInstallationAccess, signGitHubAppJwt } from "./installation-tokens"
import { requestGitHub } from "./request"
import { githubUrls } from "./urls"

// One App has one webhook for all its repositories, so the deliveries of one
// repository may be spread over several pages.
const MAX_PAGES = 3
const PAGE_SIZE = 100
const MAX_DELIVERIES = 10
const EVENTS = new Set(["push", "pull_request"])

export interface GitHubSource {
  github_installation_id: string | null
  repo_full_name: string | null
  branch: string | null
}

interface RawDelivery {
  id: string
  guid: string
  delivered_at: string
  status: string
  status_code: number
  event: string
  repository_id: number | null
}

interface AppResponse {
  status: number
  data: unknown
  next: string | null
}

/** Webhook administration answers to the App itself, not to an installation. */
async function requestAsApp(
  config: GitHubAppRow,
  method: "GET" | "POST" | "PATCH",
  path: string,
  body?: Record<string, string>
): Promise<AppResponse> {
  const api = githubUrls(config.base_url).api
  const res = await fetch(`${api}${path}`, {
    method,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${await signGitHubAppJwt(config)}`,
      "User-Agent": "ploydok",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    ...(body && { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(15_000),
  })
  // Delivery ids exceed Number.MAX_SAFE_INTEGER: keep them as strings.
  const text = (await res.text()).replace(/"id":\s*(\d+)/g, '"id":"$1"')
  let data: unknown = null
  try {
    data = JSON.parse(text)
  } catch {
    // Empty or non-JSON body: the status is enough for the callers.
  }
  const next = res.headers.get("link")?.match(/<([^>]+)>;\s*rel="next"/)?.[1]
  return {
    status: res.status,
    data,
    next: next?.startsWith(api) ? next.slice(api.length) : null,
  }
}

/** One entry per event: a redelivery keeps the GUID of the original. */
export function groupDeliveries(
  raw: RawDelivery[],
  repositoryId: number
): GitHubHookDelivery[] {
  const byGuid = new Map<string, GitHubHookDelivery>()
  const newestFirst = raw
    .filter(
      (item) => item.repository_id === repositoryId && EVENTS.has(item.event)
    )
    .sort((a, b) => Date.parse(b.delivered_at) - Date.parse(a.delivered_at))
  for (const item of newestFirst) {
    const delivered = item.status_code >= 200 && item.status_code < 300
    const known = byGuid.get(item.guid)
    if (known) {
      known.delivered ||= delivered
      continue
    }
    byGuid.set(item.guid, {
      id: item.id,
      event: item.event,
      deliveredAt: item.delivered_at,
      delivered,
      statusCode: item.status_code || null,
      status: item.status,
    })
  }
  return [...byGuid.values()].slice(0, MAX_DELIVERIES)
}

async function repositoryOf(app: GitHubSource) {
  const access = await getInstallationAccess(app.github_installation_id!)
  const { status, data } = await requestGitHub(
    access,
    "GET",
    `/repos/${app.repo_full_name}`
  )
  if (status === 403 || status === 404) return null
  if (status !== 200) throw new Error(`GitHub repository returned ${status}`)
  const repository = data as { id: number; html_url: string }
  return { access, id: repository.id, url: repository.html_url }
}

/** What GitHub says of an app's source: access, then webhook deliveries. */
export async function readGitHubSourceStatus(
  db: Db,
  app: GitHubSource
): Promise<GitHubSourceStatus> {
  const none = { repositoryUrl: null, webhook: null }
  const config =
    app.github_installation_id && app.repo_full_name
      ? await getGitHubAppConfigForInstallation(db, app.github_installation_id)
      : null
  if (!config) return { access: "installation_missing", ...none }

  const installation = await requestAsApp(
    config,
    "GET",
    `/app/installations/${app.github_installation_id}`
  )
  if (installation.status === 404)
    return { access: "installation_missing", ...none }
  if (installation.status !== 200)
    throw new Error(`GitHub installation returned ${installation.status}`)
  if ((installation.data as { suspended_at?: string | null }).suspended_at)
    return { access: "installation_suspended", ...none }

  const repository = await repositoryOf(app)
  if (!repository) return { access: "repository_missing", ...none }

  const branch = app.branch
    ? await requestGitHub(
        repository.access,
        "GET",
        `/repos/${app.repo_full_name}/branches/${encodeURIComponent(app.branch)}`
      )
    : null
  const hook = await requestAsApp(config, "GET", "/app/hook/config")
  if (hook.status !== 200 && hook.status !== 404)
    throw new Error(`GitHub App webhook returned ${hook.status}`)
  const url = (hook.data as { url?: string } | null)?.url || null

  const raw: RawDelivery[] = []
  let path: string | null = url
    ? `/app/hook/deliveries?per_page=${PAGE_SIZE}`
    : null
  for (let page = 0; path && page < MAX_PAGES; page++) {
    const deliveries: AppResponse = await requestAsApp(config, "GET", path)
    if (deliveries.status !== 200)
      throw new Error(`GitHub deliveries returned ${deliveries.status}`)
    raw.push(...(deliveries.data as RawDelivery[]))
    path = deliveries.next
  }
  return {
    access: branch?.status === 404 ? "branch_missing" : "ok",
    repositoryUrl: repository.url,
    webhook: { url, deliveries: groupDeliveries(raw, repository.id) },
  }
}

/**
 * Asks GitHub to send one delivery again. Returns false when the delivery is
 * unknown or belongs to another repository of the same App.
 */
export async function redeliverGitHubWebhook(
  db: Db,
  app: GitHubSource,
  deliveryId: string
): Promise<boolean> {
  if (!app.github_installation_id || !app.repo_full_name) return false
  const config = await getGitHubAppConfigForInstallation(
    db,
    app.github_installation_id
  )
  const repository = config ? await repositoryOf(app) : null
  if (!config || !repository) return false

  const path = `/app/hook/deliveries/${deliveryId}`
  const delivery = await requestAsApp(config, "GET", path)
  if (
    delivery.status !== 200 ||
    (delivery.data as RawDelivery).repository_id !== repository.id
  )
    return false
  const { status } = await requestAsApp(config, "POST", `${path}/attempts`)
  if (status !== 202) throw new Error(`GitHub redelivery returned ${status}`)
  return true
}

export class GitHubWebhookRefusedError extends Error {
  constructor(readonly status: number) {
    super(`GitHub App webhook returned ${status}`)
    this.name = "GitHubWebhookRefusedError"
  }
}

/** The webhook of an App, shared by every repository it is installed on. */
export async function readAppWebhook(
  config: GitHubAppRow
): Promise<GitHubAppWebhook> {
  const [app, hook] = await Promise.all([
    requestAsApp(config, "GET", "/app"),
    requestAsApp(config, "GET", "/app/hook/config"),
  ])
  if (app.status !== 200) throw new GitHubWebhookRefusedError(app.status)
  if (hook.status !== 200 && hook.status !== 404)
    throw new GitHubWebhookRefusedError(hook.status)
  const { events, slug, owner } = app.data as {
    events?: string[]
    slug: string
    owner?: { login: string; type: string } | null
  }
  const url = (hook.data as { url?: string } | null)?.url || null
  const deliveries = url
    ? await requestAsApp(config, "GET", "/app/hook/deliveries?per_page=1")
    : null
  const last =
    deliveries?.status === 200
      ? (deliveries.data as RawDelivery[])[0]
      : undefined
  const web = githubUrls(config.base_url).web
  return {
    url,
    missingEvents: GITHUB_WEBHOOK_EVENTS.filter(
      (event) => !events?.includes(event)
    ),
    lastDelivery: last
      ? {
          at: last.delivered_at,
          delivered: last.status_code >= 200 && last.status_code < 300,
        }
      : null,
    settingsUrl:
      owner?.type === "Organization"
        ? `${web}/organizations/${encodeURIComponent(owner.login)}/settings/apps/${encodeURIComponent(slug)}`
        : `${web}/settings/apps/${encodeURIComponent(slug)}`,
  }
}

/**
 * Point an existing App at a webhook address, with a new secret that nobody
 * has to copy. The secret is stored only if GitHub accepts it: both sides keep
 * the previous one otherwise.
 */
export async function activateAppWebhook(
  db: Db,
  config: GitHubAppRow,
  url: string,
  actorUserId: string | null
): Promise<void> {
  const secret = randomBytes(32).toString("hex")
  const sealed = await encryptField(secret)
  await db.transaction(async (tx) => {
    const transactionDb = tx as unknown as Db
    if (!(await setGitHubAppWebhookSecret(transactionDb, config.id, sealed)))
      throw new GitHubWebhookRefusedError(404)
    await insertAuditEntry(transactionDb, {
      user_id: actorUserId,
      action: "github.webhook.activated",
      target_type: "github_app",
      target_id: config.id,
      metadata: JSON.stringify({ url }),
      created_at: new Date(),
    })
    const { status } = await requestAsApp(config, "PATCH", "/app/hook/config", {
      url,
      secret,
      content_type: "json",
      insecure_ssl: "0",
    })
    if (status !== 200) throw new GitHubWebhookRefusedError(status)
  })
}
