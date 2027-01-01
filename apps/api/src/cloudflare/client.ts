// SPDX-License-Identifier: AGPL-3.0-only
import { isIP } from "node:net"
import type {
  CdnConfig,
  CloudflareDnsInput,
  CloudflareDnsRecord,
  CloudflareZone,
} from "@ploydok/shared"

const CF_API = "https://api.cloudflare.com/client/v4"

export type CloudflareFetch = (
  url: string | URL | Request,
  init?: RequestInit
) => Promise<Response>

interface CfEnvelope<T> {
  success: boolean
  errors?: Array<{ message?: string }>
  result: T
  result_info?: {
    page?: number
    total_pages?: number
    /** R2 lists. The others use `cursors`. */
    cursor?: string
    cursors?: { after?: string }
  }
}

interface CfZone {
  id: string
  name: string
  account?: { id?: string; name?: string }
  plan?: { name?: string }
  status?: string
}

export class CloudflareError extends Error {
  constructor(
    readonly code: string,
    readonly status: 400 | 403 | 404 | 409 | 429 | 502 = 400,
    readonly redirectUri?: string
  ) {
    super(code)
  }
}

export function cloudflareFailure(err: unknown): string {
  return err instanceof CloudflareError ? err.code : "CF_UNAVAILABLE"
}

function zoneSummary(zone: CfZone): CloudflareZone {
  return {
    id: zone.id,
    name: zone.name.toLowerCase(),
    accountId: zone.account?.id ?? null,
    accountName: zone.account?.name ?? null,
    plan: zone.plan?.name ?? null,
    status: zone.status ?? "unknown",
  }
}

interface CfRulesetRule {
  id?: string
  ref?: string
  description?: string
  expression: string
  action: string
  action_parameters?: Record<string, unknown>
  enabled?: boolean
}

interface CfRuleset {
  id: string
  rules?: Array<CfRulesetRule>
}

/** Comment of the DNS records created for a custom domain, before its id. */
export const DOMAIN_RECORD_MARK = "Ploydok domain "

export interface ProxyRecordInput {
  zoneId: string
  hostname: string
  origin: string
  ownedId?: string | null
}

export interface UpsertCloudflareCdnInput {
  appId: string
  zoneId: string
  hostname: string
  origin: string
  config: Pick<CdnConfig, "cache_ttl_s" | "cache_paths">
}

function cfError(status: number): CloudflareError {
  if (status === 401 || status === 403)
    return new CloudflareError("CF_PERMISSION", 403)
  if (status === 404) return new CloudflareError("CF_NOT_FOUND", 404)
  if (status === 409) return new CloudflareError("CF_CONFLICT", 409)
  if (status === 429) return new CloudflareError("CF_RATE_LIMIT", 429)
  if (status >= 500) return new CloudflareError("CF_UNAVAILABLE", 502)
  return new CloudflareError("CF_REJECTED")
}

export function detectDnsRecordType(origin: string): "A" | "AAAA" | "CNAME" {
  return isIP(origin) === 4 ? "A" : isIP(origin) === 6 ? "AAAA" : "CNAME"
}

function escapeExpressionValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')
}

function pathExpression(paths: Array<string>): string {
  if (paths.length === 0) return "true"
  const parts = paths.map((path) => {
    const trimmed = path.trim()
    if (trimmed.endsWith("*")) {
      return `starts_with(http.request.uri.path, "${escapeExpressionValue(
        trimmed.slice(0, -1)
      )}")`
    }
    return `http.request.uri.path eq "${escapeExpressionValue(trimmed)}"`
  })
  return parts.length === 1 ? parts[0]! : `(${parts.join(" or ")})`
}

function cacheRuleExpression(hostname: string, paths: Array<string>): string {
  const host = `http.host eq "${escapeExpressionValue(hostname)}"`
  return paths.length ? `${host} and ${pathExpression(paths)}` : host
}

function buildCacheRule(input: UpsertCloudflareCdnInput): CfRulesetRule {
  const ttl = input.config.cache_ttl_s
  const enabled = ttl > 0
  return {
    ref: `ploydok-app-${input.appId}`,
    description: `Ploydok CDN cache for ${input.hostname}`,
    expression: cacheRuleExpression(input.hostname, input.config.cache_paths),
    action: "set_cache_settings",
    enabled,
    action_parameters: enabled
      ? {
          cache: true,
          edge_ttl: {
            mode: "override_origin",
            default: ttl,
            // Without this the TTL also applies to errors: a file missing for
            // one second during a deployment would stay a 404 until it ends.
            status_code_ttl: [{ status_code_range: { from: 400 }, value: -1 }],
          },
          browser_ttl: {
            mode: "respect_origin",
          },
        }
      : {
          cache: false,
        },
  }
}

export class CloudflareClient {
  private readonly fetchFn: CloudflareFetch

  constructor(
    private readonly apiToken: string,
    fetchFn: CloudflareFetch = fetch
  ) {
    this.fetchFn = fetchFn
  }

  private headers(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.apiToken}`,
      "Content-Type": "application/json",
    }
  }

  async request<T>(
    path: string,
    init: Omit<RequestInit, "headers"> & {
      headers?: Record<string, string>
    } = {}
  ): Promise<CfEnvelope<T>> {
    let res: Response
    try {
      res = await this.fetchFn(`${CF_API}${path}`, {
        ...init,
        headers: { ...this.headers(), ...init.headers },
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      })
    } catch {
      throw new CloudflareError("CF_UNAVAILABLE", 502)
    }
    const body = (await res.json().catch(() => null)) as CfEnvelope<T> | null
    if (!res.ok || !body?.success) throw cfError(res.status)
    return body
  }

  async list<T>(
    path: string,
    params: Record<string, string> = {}
  ): Promise<T[]> {
    const rows: T[] = []
    const query = new URLSearchParams({ per_page: "50", ...params })
    for (let page = 1; ; page++) {
      const body = await this.request<T[]>(`${path}?${query}`)
      if (!Array.isArray(body.result))
        throw new CloudflareError("CF_UNAVAILABLE", 502)
      rows.push(...body.result)
      const next = body.result_info?.cursors?.after
      if (next && next !== query.get("cursor")) query.set("cursor", next)
      else if (page < (body.result_info?.total_pages ?? 1))
        query.set("page", String(page + 1))
      else return rows
    }
  }

  async verifyToken(accountId?: string | null): Promise<void> {
    const verify = async (path: string) => {
      const { result } = await this.request<{ status: string }>(path)
      if (result?.status !== "active")
        throw new CloudflareError("CF_INVALID_TOKEN", 403)
    }
    try {
      await verify("/user/tokens/verify")
    } catch (err) {
      if (
        !accountId ||
        !(err instanceof CloudflareError) ||
        ![400, 403].includes(err.status) ||
        err.code === "CF_INVALID_TOKEN"
      )
        throw err
      await verify(`/accounts/${accountId}/tokens/verify`)
    }
  }

  async listZones(accountId?: string | null): Promise<CloudflareZone[]> {
    const rows = await this.list<CfZone>(
      "/zones",
      accountId ? { "account.id": accountId } : {}
    )
    return rows
      .map(zoneSummary)
      .filter((zone) => !accountId || zone.accountId === accountId)
  }

  async getZone(
    zoneId: string,
    accountId?: string | null
  ): Promise<CloudflareZone> {
    const zone = zoneSummary(
      (await this.request<CfZone>(`/zones/${zoneId}`)).result
    )
    if (zone.id !== zoneId || (accountId && zone.accountId !== accountId)) {
      throw new CloudflareError("CF_ZONE", 403)
    }
    return zone
  }

  async listRecords(
    zoneId: string,
    name?: string
  ): Promise<CloudflareDnsRecord[]> {
    const records = await this.list<CloudflareDnsRecord>(
      `/zones/${zoneId}/dns_records`,
      name ? { name } : {}
    )
    return records
      .filter((r) => !name || r.name.toLowerCase() === name.toLowerCase())
      .map(
        ({
          id,
          type,
          content,
          name,
          ttl,
          proxied,
          modified_on,
          priority,
          comment,
        }) => ({
          id,
          type,
          name,
          content,
          ttl,
          proxied: !!proxied,
          modified_on,
          ...(priority == null ? {} : { priority }),
          ...(comment ? { comment } : {}),
        })
      )
  }

  async writeRecord(
    zoneId: string,
    data: CloudflareDnsInput & { comment?: string },
    id?: string
  ) {
    const { result } = await this.request<CloudflareDnsRecord>(
      `/zones/${zoneId}/dns_records${id ? "/" + id : ""}`,
      { method: id ? "PATCH" : "POST", body: JSON.stringify(data) }
    )
    if (!result?.id) throw new CloudflareError("CF_UNAVAILABLE", 502)
    return result.id
  }

  async deleteRecord(zoneId: string, id: string) {
    await this.request(`/zones/${zoneId}/dns_records/${id}`, {
      method: "DELETE",
    })
  }

  async planProxy(input: ProxyRecordInput) {
    const type = detectDnsRecordType(input.origin)
    const records = await this.listRecords(input.zoneId, input.hostname)
    const candidates = records.filter((r) => r.type === type)
    const conflicts = records.some(
      (r) =>
        (type === "CNAME" && r.type !== type) ||
        (r.type === "CNAME" && type !== r.type)
    )
    if (conflicts || candidates.length > 1)
      throw new CloudflareError("CF_DNS_CONFLICT", 409)
    const record = candidates[0]
    const sameOrigin =
      record?.content.toLowerCase() === input.origin.toLowerCase()
    const unchanged = sameOrigin && record.proxied
    // Our own record for this domain only needs the proxy switched on.
    const ours =
      record?.id === input.ownedId ||
      (sameOrigin && record.comment?.startsWith(DOMAIN_RECORD_MARK))
    if (record && !unchanged && !ours) {
      throw new CloudflareError("CF_DNS_CONFLICT", 409)
    }
    const action = !record ? "create" : unchanged ? "keep" : "update"
    return { type, action, id: record?.id ?? null } as const
  }

  async upsertProxiedDnsRecord(input: ProxyRecordInput): Promise<string> {
    const plan = await this.planProxy(input)
    if (plan.action === "keep" && plan.id) return plan.id
    return this.writeRecord(
      input.zoneId,
      {
        type: plan.type,
        name: input.hostname,
        content: input.origin,
        ttl: 1,
        proxied: true,
      },
      plan.id ?? undefined
    )
  }

  private async cacheRules(zoneId: string): Promise<CfRuleset | null> {
    try {
      return (
        await this.request<CfRuleset>(
          `/zones/${zoneId}/rulesets/phases/http_request_cache_settings/entrypoint`
        )
      ).result
    } catch (error) {
      if (error instanceof CloudflareError && error.status === 404) return null
      throw error
    }
  }

  async upsertCacheRule(input: UpsertCloudflareCdnInput) {
    const rule = buildCacheRule(input)
    const base = `/zones/${input.zoneId}/rulesets`
    const existing = await this.cacheRules(input.zoneId)
    const current = existing?.rules?.find((r) => r.ref === rule.ref)
    const path = existing
      ? `${base}/${existing.id}/rules${current?.id ? "/" + current.id : ""}`
      : base
    // POST and PATCH both return the entire ruleset. Append new rules to
    // preserve existing positions. Cloudflare numbers explicit positions from 1.
    const { result } = await this.request<CfRuleset>(path, {
      method: current?.id ? "PATCH" : "POST",
      body: JSON.stringify(
        existing
          ? rule
          : {
              name: "Ploydok cache rules",
              kind: "zone",
              phase: "http_request_cache_settings",
              rules: [rule],
            }
      ),
    })
    const saved = result?.rules?.find((r) => r.ref === rule.ref)
    if (!result?.id || !saved?.id)
      throw new CloudflareError("CF_RULE_MISSING", 502)
    return { rulesetId: result.id, ruleId: saved.id }
  }

  async disableCacheRule(zoneId: string, appId: string) {
    const set = await this.cacheRules(zoneId)
    const rule = set?.rules?.find((r) => r.ref === `ploydok-app-${appId}`)
    if (!set || !rule?.id || rule.enabled === false) return
    const { result } = await this.request<CfRuleset>(
      `/zones/${zoneId}/rulesets/${set.id}/rules/${rule.id}`,
      {
        method: "PATCH",
        body: JSON.stringify({
          ref: rule.ref,
          description: rule.description,
          action: rule.action,
          action_parameters: rule.action_parameters,
          expression: rule.expression,
          enabled: false,
        }),
      }
    )
    if (!result.rules?.some((r) => r.ref === rule.ref && r.enabled === false)) {
      throw new CloudflareError("CF_RULE_MISSING", 502)
    }
  }

  async removeCacheRule(zoneId: string, appId: string) {
    const set = await this.cacheRules(zoneId)
    const rule = set?.rules?.find((r) => r.ref === `ploydok-app-${appId}`)
    if (set && rule?.id)
      await this.request(
        `/zones/${zoneId}/rulesets/${set.id}/rules/${rule.id}`,
        { method: "DELETE" }
      )
  }

  async purgeHostname(
    zoneId: string,
    hostname: string,
    paths?: string[]
  ): Promise<void> {
    const send = (body: object) =>
      this.request<{ id: string }>(`/zones/${zoneId}/purge_cache`, {
        method: "POST",
        body: JSON.stringify(body),
      })
    if (!paths) {
      await send({ hosts: [hostname] })
      return
    }
    const prefixes = paths
      .filter((path) => path.endsWith("*"))
      .map((path) => hostname + path.slice(0, -1))
    const files = paths
      .filter((path) => !path.endsWith("*"))
      // Cloudflare caches both schemes apart. The other scopes cover both.
      .flatMap((path) =>
        ["https", "http"].map((scheme) => `${scheme}://${hostname}${path}`)
      )
    if (prefixes.length) await send({ prefixes })
    // 30 files per call is accepted on every plan.
    for (let i = 0; i < files.length; i += 30)
      await send({ files: files.slice(i, i + 30) })
  }
}
