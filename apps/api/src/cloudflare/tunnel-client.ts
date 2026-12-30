// SPDX-License-Identifier: AGPL-3.0-only
import { z } from "zod"
import type { CloudflareTunnel } from "@ploydok/shared"
import { CloudflareClient, CloudflareError } from "./client"

export interface TunnelSummary {
  id: string
  name: string
  status: CloudflareTunnel["status"]
  deleted_at?: string | null
  connections?: Array<{ client_id?: string; is_pending_reconnect?: boolean }>
}

export type TunnelIngress = {
  hostname?: string
  path?: string
  service: string
  originRequest?: {
    httpHostHeader?: string
    originServerName?: string
    access?: { required: boolean; teamName: string; audTag: string[] }
  }
}

export type TunnelConfig = { ingress: TunnelIngress[]; [key: string]: unknown }

export function connectionCounts(tunnel: TunnelSummary) {
  const active = (tunnel.connections ?? []).filter(
    (c) => !c.is_pending_reconnect
  )
  return {
    replicas: new Set(active.map((c) => c.client_id).filter(Boolean)).size,
    connections: active.length,
  }
}

export const connectorToken = z
  .string()
  .trim()
  .min(20)
  .max(8192)
  .regex(/^[A-Za-z0-9._+/=-]+$/)

export class TunnelClient {
  private readonly base: string
  constructor(
    private client: CloudflareClient,
    private accountId: string
  ) {
    this.base = `/accounts/${accountId}/cfd_tunnel`
  }

  async list() {
    const tunnels = await this.client.list<TunnelSummary>(this.base, {
      is_deleted: "false",
    })
    return tunnels.filter((t) => !t.deleted_at)
  }

  async create(name: string) {
    const { result } = await this.client.request<TunnelSummary>(this.base, {
      method: "POST",
      body: JSON.stringify({ name, config_src: "cloudflare" }),
    })
    if (!z.uuid().safeParse(result?.id).success)
      throw new CloudflareError("CF_TUNNEL", 502)
    return result.id
  }

  async read(id: string) {
    return (await this.client.request<TunnelSummary>(`${this.base}/${id}`))
      .result
  }

  async remove(id: string) {
    await this.client.request(`${this.base}/${id}`, { method: "DELETE" })
  }

  async token(id: string) {
    const { result } = await this.client.request<string>(
      `${this.base}/${id}/token`
    )
    const parsed = connectorToken.safeParse(result)
    if (!parsed.success) throw new CloudflareError("CF_TUNNEL", 502)
    return parsed.data
  }

  async config(id: string): Promise<TunnelConfig> {
    const { result } = await this.client.request<{ config: TunnelConfig }>(
      `${this.base}/${id}/configurations`
    )
    if (!Array.isArray(result?.config?.ingress))
      throw new CloudflareError("CF_TUNNEL_CONFIG", 409)
    return result.config
  }

  async configure(id: string, config: TunnelConfig) {
    await this.client.request(`${this.base}/${id}/configurations`, {
      method: "PUT",
      body: JSON.stringify({ config }),
    })
  }

  async accessFor(hostname: string) {
    const base = `/accounts/${this.accountId}/access`
    const apps = await this.client.list<{
      type: string
      domain: string
      aud: string
    }>(`${base}/apps`, { type: "self_hosted" })
    const app = apps.find(
      (a) => a.type === "self_hosted" && a.domain === hostname
    )
    if (!app?.aud) throw new CloudflareError("CF_ACCESS_REQUIRED", 409)
    const { result } = await this.client.request<{ auth_domain: string }>(
      `${base}/organizations`
    )
    const team = /^([\w-]+)\.cloudflareaccess\.com$/.exec(
      result?.auth_domain
    )?.[1]
    if (!team) throw new CloudflareError("CF_ACCESS_REQUIRED", 409)
    return { required: true, teamName: team, audTag: [app.aud] }
  }
}

/**
 * Replace or remove our own rule for a hostname. Our rules carry the public
 * hostname as Host header, so any other rule for it is refused, not overwritten.
 */
export function changeIngress(
  config: TunnelConfig,
  hostname: string,
  owned: boolean,
  route: TunnelIngress | null
): TunnelConfig {
  const current = config.ingress.filter((r) => r.hostname === hostname)
  if (
    current.length > 1 ||
    current.some(
      (r) =>
        !owned ||
        r.originRequest?.httpHostHeader !== hostname ||
        r.path
    )
  )
    throw new CloudflareError("CF_ROUTE_CONFLICT", 409)

  const other = config.ingress.filter((r) => r.hostname !== hostname)
  const fallback = other.at(-1)
  if (
    fallback?.hostname ||
    fallback?.path ||
    fallback?.service !== "http_status:404"
  ) {
    throw new CloudflareError("CF_TUNNEL_CONFIG", 409)
  }
  return { ...config, ingress: route ? [route, ...other] : other }
}

/** Stop serving a hostname at Cloudflare, and optionally drop its DNS record. */
export async function removeTunnelRoute(
  client: CloudflareClient,
  remote: TunnelClient,
  route: {
    tunnel_id: string
    hostname: string
    zone_id: string
    dns_record_id: string | null
  },
  deleteDns: boolean
): Promise<void> {
  const config = await remote.config(route.tunnel_id)
  const next = changeIngress(config, route.hostname, true, null)
  if (deleteDns) {
    if (!route.dns_record_id) throw new CloudflareError("CF_DNS_CONFLICT", 409)
    const records = await client.listRecords(route.zone_id, route.hostname)
    const record = records.find((r) => r.id === route.dns_record_id)
    if (
      record &&
      (record.type !== "CNAME" ||
        record.content !== route.tunnel_id + ".cfargotunnel.com")
    ) {
      throw new CloudflareError("CF_CHANGED", 409)
    }
    if (record) await client.deleteRecord(route.zone_id, record.id)
  }
  if (next.ingress.length !== config.ingress.length)
    await remote.configure(route.tunnel_id, next)
}
