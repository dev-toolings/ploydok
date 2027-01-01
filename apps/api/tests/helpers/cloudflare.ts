// SPDX-License-Identifier: AGPL-3.0-only
import { randomBytes } from "node:crypto"
import type { CloudflareFetch } from "../../src/cloudflare/client"
import type { TunnelConfig, TunnelSummary } from "../../src/cloudflare/tunnel-client"
import type { CloudflareDnsRecord } from "@ploydok/shared"

const success = (result: unknown) => Response.json({ success: true, result })
const reject = (status: number) =>
  Response.json({ success: false, result: null }, { status })
const unique = () => randomBytes(16).toString("hex")

// Stateful API responses for integration tests. No credentials or external
// calls. The rules endpoints return the full ruleset on both POST and PATCH.
export function cloudflareFixture() {
  const accountId = "a".repeat(32)
  const zone = {
    id: "b".repeat(32),
    name: "example.test",
    account: { id: accountId },
    plan: { name: "Free" },
    status: "active",
  }
  const records = new Map<string, CloudflareDnsRecord>()
  const tunnels = new Map<string, TunnelSummary>()
  const configs = new Map<string, TunnelConfig>()
  const calls: string[] = []
  /** Keyed by jurisdiction and name, like R2 itself. */
  const buckets = new Set<string>()
  type R2Token = { id: string; value: string; policies: unknown }
  const r2Tokens = new Map<string, R2Token>()
  type Rule = { id: string; ref: string; enabled: boolean; expression: string }
  const rules: Rule[] = []
  const behavior = {
    rejectCache: false,
    rejectDns: false,
    rejectToken: false,
    rejectPurge: false,
    rejectTokens: false,
  }
  const fetchFn: CloudflareFetch = async (target, init = {}) => {
    const url = new URL(target instanceof Request ? target.url : target)
    if (url.origin !== "https://api.cloudflare.com")
      throw new Error("Unrecognized origin")
    const path = url.pathname.replace(/^\/client\/v4/, "")
    const method = init.method ?? "GET"
    const data = init.body ? JSON.parse(String(init.body)) : {}
    calls.push(method + " " + path)
    if (path.endsWith("/tokens/verify"))
      return behavior.rejectToken ? reject(403) : success({ status: "active" })
    if (path === "/zones") return success([zone])
    if (path === "/zones/" + zone.id) return success(zone)
    const [, root, id, type, item, sub, subId] = path.split("/")
    if (root === "zones" && id === zone.id) {
      if (type === "dns_records") {
        if (method === "GET")
          return item
            ? records.has(item)
              ? success(records.get(item))
              : reject(404)
            : success(
                [...records.values()].filter(
                  (r) =>
                    !url.searchParams.has("name") ||
                    r.name === url.searchParams.get("name")
                )
              )
        if (behavior.rejectDns) return reject(403)
        if (item && method === "DELETE")
          return records.delete(item) ? success({ id: item }) : reject(404)
        if (item && !records.has(item)) return reject(404)
        const record = {
          ...data,
          id: item ?? unique(),
          modified_on: new Date().toISOString(),
        }
        records.set(record.id, record)
        return success(record)
      }
      if (type === "purge_cache")
        return behavior.rejectPurge ? reject(403) : success({ id })
      if (type === "rulesets") {
        if (method === "GET")
          return rules.length ? success({ id: "set", rules }) : reject(404)
        if (method === "DELETE") {
          const index = rules.findIndex((r) => r.id === subId)
          if (index < 0) return reject(404)
          rules.splice(index, 1)
          return success({ id: "set", rules })
        }
        if (behavior.rejectCache) return reject(403)
        if (data.position?.index === 0) return reject(400)
        const rule = item ? data : data.rules[0]
        if (method === "PATCH") {
          const index = rules.findIndex((r) => r.id === subId)
          if (index < 0) return reject(404)
          rules[index] = { ...rule, id: subId }
        } else rules.push({ ...rule, id: unique() })
        return success({ id: "set", rules })
      }
    }
    if (root === "accounts" && id === accountId) {
      if (type === "access" && item === "apps") {
        return success([
          {
            type: "self_hosted",
            domain: "private.example.test",
            aud: "test-audience",
          },
        ])
      }
      if (type === "access" && item === "organizations")
        return success({ auth_domain: "example.cloudflareaccess.com" })
      if (type === "r2" && item === "buckets") {
        const jurisdiction = new Headers(init.headers).get("cf-r2-jurisdiction")
        const prefix = jurisdiction + "/"
        if (method === "POST") {
          buckets.add(prefix + data.name)
          return success({ name: data.name })
        }
        if (sub)
          return buckets.has(prefix + sub)
            ? success({ name: sub })
            : reject(404)
        // One bucket per page, to exercise the cursor.
        const names = [...buckets]
          .filter((key) => key.startsWith(prefix))
          .map((key) => key.slice(prefix.length))
        const index = Number(url.searchParams.get("cursor") ?? 0)
        return Response.json({
          success: true,
          result: { buckets: names.slice(index, index + 1).map((name) => ({ name })) },
          result_info:
            index + 1 < names.length ? { cursor: String(index + 1) } : {},
        })
      }
      if (type === "tokens") {
        if (behavior.rejectTokens) return reject(403)
        if (item === "permission_groups")
          return success([
            { id: "read-group", name: "Workers R2 Storage Bucket Item Read" },
            { id: "write-group", name: "Workers R2 Storage Bucket Item Write" },
          ])
        if (method === "DELETE")
          return r2Tokens.delete(item!) ? success({ id: item }) : reject(404)
        const token = { id: unique(), value: unique(), policies: data.policies }
        r2Tokens.set(token.id, token)
        return success(token)
      }
      if (type !== "cfd_tunnel") return reject(404)
      if (!item && method === "GET") return success([...tunnels.values()])
      if (!item && method === "POST") {
        const created: TunnelSummary = {
          id: crypto.randomUUID(),
          name: data.name,
          status: "inactive",
          connections: [],
        }
        tunnels.set(created.id, created)
        return success(created)
      }
      if (!item || !tunnels.has(item)) return reject(404)
      if (sub === "token") return success(unique())
      if (sub === "configurations") {
        if (method === "PUT") configs.set(item, data.config)
        return success({ config: configs.get(item) })
      }
      if (method === "DELETE") {
        configs.delete(item)
        tunnels.delete(item)
        return success({ id: item })
      }
      return success(tunnels.get(item))
    }
    return reject(404)
  }
  return {
    fetchFn,
    accountId,
    zone,
    calls,
    records,
    rules,
    behavior,
    tunnels,
    configs,
    buckets,
    r2Tokens,
  }
}
