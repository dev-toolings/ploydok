// SPDX-License-Identifier: AGPL-3.0-only
import { apps, domains, type Db } from "@ploydok/db"
import type { Agent } from "../agent"
import { pickCaddyIngressContainer } from "../caddy/attachment"
import { REQUEST_LOG_NAME } from "../caddy/access-logging"
import { getSharedAgent } from "../debug/singletons"
import { childLogger } from "../logger"

export type RuntimeLogSource = "app" | "requests" | "all"
export function runtimeLogSource(value?: string): RuntimeLogSource | null {
  return value === undefined || value === "app"
    ? "app"
    : value === "requests" || value === "all"
      ? value
      : null
}
export interface RequestLog {
  t: number
  kind: "request"
  method: string
  host: string
  path: string
  status: number
  durationMs: number
  size: number
  requestId: string
  line: string
}
export function normalizeRequestHost(value: string): string {
  try {
    return new URL(`http://${value}`).hostname.toLowerCase().replace(/\.$/, "")
  } catch {
    return ""
  }
}

/** Allowlist only. Raw headers, query values and client addresses never leave here. */
export function parseCaddyRequest(line: string): RequestLog | null {
  try {
    const data = JSON.parse(line)
    if (data?.logger !== REQUEST_LOG_NAME || !data.request) return null
    const { method, host, uri } = data.request
    if (
      typeof method !== "string" ||
      !/^[A-Z-]{1,32}$/.test(method) ||
      typeof host !== "string" ||
      typeof uri !== "string"
    )
      return null
    if (
      ![data.ts, data.status, data.duration, data.size].every(
        (v: unknown) => typeof v === "number" && Number.isFinite(v)
      )
    )
      return null
    if (
      data.status < 100 ||
      data.status > 599 ||
      data.duration < 0 ||
      data.size < 0
    )
      return null
    const normalizedHost = normalizeRequestHost(host)
    if (!normalizedHost || !uri.startsWith("/")) return null
    const path = uri
      .split(/[?#]/, 1)[0]!
      .replace(/[\x00-\x1f\x7f]/g, "")
      .slice(0, 8192)
    const requestId =
      typeof data.request_id === "string"
        ? data.request_id.replace(/[^a-zA-Z0-9._:-]/g, "").slice(0, 128)
        : ""
    const durationMs = Math.round(data.duration * 1000 * 100) / 100
    const level =
      data.status >= 500 ? "error" : data.status >= 400 ? "warn" : "info"
    return {
      t: data.ts * 1000,
      kind: "request",
      method,
      host: normalizedHost,
      path,
      status: data.status,
      durationMs,
      size: data.size,
      requestId,
      line: `[${level}] ${method} ${path}  ${data.status}  ${durationMs} ms  ${normalizedHost}  ${data.size} B${requestId ? `  request_id=${requestId}` : ""}`,
    }
  } catch {
    return null
  }
}

interface RequestHost {
  appId: string
  host: string | null
  createdAt?: Date
}

export function mapRequestHosts(rows: Array<RequestHost>) {
  const hosts = new Map<string, RequestHost | null>()
  for (const row of rows) {
    if (!row.host) continue
    const host = normalizeRequestHost(row.host)
    if (!host) continue
    const previous = hosts.get(host)
    if (previous !== undefined && previous?.appId !== row.appId) {
      hosts.set(host, null)
    } else if (
      !previous ||
      (row.createdAt?.getTime() ?? 0) >= (previous.createdAt?.getTime() ?? 0)
    ) {
      hosts.set(host, row)
    }
  }
  return hosts
}
export function requestApp(
  hosts: ReturnType<typeof mapRequestHosts>,
  host: string,
  at = Date.now()
): string | undefined {
  const normalized = normalizeRequestHost(host)
  let match = hosts.get(normalized)
  if (match === undefined) {
    const dot = normalized.indexOf(".")
    if (dot > 0) match = hosts.get(`*${normalized.slice(dot)}`)
  }
  // Never replay traffic that predates the app or its custom domain.
  if (!match || (match.createdAt && at < match.createdAt.getTime())) return
  return match.appId
}

type Listener = (entry: RequestLog) => void
interface Dependencies {
  agent: () => Pick<Agent, "listContainers" | "containerLogs">
  loadHosts: () => Promise<Array<RequestHost>>
}
const log = childLogger("request-logs")
const HISTORY_MS = 60 * 60 * 1000
const MAX_REQUESTS = 500

/** One demand-driven Caddy stream shared by all apps and snapshot callers. */
export class RequestLogs {
  private readonly subscribers = new Map<string, Set<Listener>>()
  private readonly rings = new Map<string, Array<RequestLog>>()
  private hosts = mapRequestHosts([])
  private refreshedAt = 0
  private refresh: Promise<void> | null = null
  private running: Promise<void> | null = null
  private history: Promise<void> | null = null
  private sinceUnix = 0
  private iterator: AsyncIterator<{ line: string }> | null = null
  private retry: ReturnType<typeof setTimeout> | null = null
  private generation = 0
  constructor(private readonly deps: Dependencies) {}

  private async refreshHosts(): Promise<void> {
    if (Date.now() - this.refreshedAt < 10_000) return
    if (!this.refresh)
      this.refresh = this.deps
        .loadHosts()
        .then((rows) => {
          this.hosts = mapRequestHosts(rows)
          this.refreshedAt = Date.now()
          for (const [appId, ring] of this.rings) {
            const kept = ring.filter(
              (entry) =>
                requestApp(this.hosts, entry.host, entry.t) === appId &&
                entry.t > this.refreshedAt - HISTORY_MS
            )
            if (kept.length) this.rings.set(appId, kept)
            else this.rings.delete(appId)
          }
        })
        .finally(() => {
          this.refresh = null
        })
    await this.refresh
  }

  async replay(
    appId: string,
    limit = MAX_REQUESTS
  ): Promise<Array<RequestLog>> {
    await this.refreshHosts()
    // Prime the per-app rings once before sending anything to a new viewer.
    // Concurrent snapshots and streams await the same finite Docker read.
    if (!this.running) {
      this.history ??= this.read(false).finally(() => {
        this.history = null
      })
      await this.history
    }
    const cutoff = Date.now() - HISTORY_MS
    return (this.rings.get(appId) ?? [])
      .filter((entry) => entry.t > cutoff)
      .slice(-limit)
  }

  subscribe(appId: string, listener: Listener): () => void {
    const listeners = this.subscribers.get(appId) ?? new Set<Listener>()
    listeners.add(listener)
    this.subscribers.set(appId, listeners)
    this.start()
    return () => {
      listeners.delete(listener)
      if (!listeners.size) this.subscribers.delete(appId)
      if (!this.subscribers.size) {
        this.generation++
        if (this.retry) clearTimeout(this.retry)
        this.retry = null
        const iterator = this.iterator
        this.iterator = null
        void iterator?.return?.()
      }
    }
  }

  private start(): void {
    if (this.running || this.retry || !this.subscribers.size) return
    const generation = this.generation
    this.running = this.read(true)
      .catch((err) => {
        if (generation === this.generation)
          log.warn({ err }, "Caddy request stream interrupted")
      })
      .finally(() => {
        this.running = null
        this.iterator = null
        if (this.subscribers.size)
          this.retry = setTimeout(() => {
            this.retry = null
            this.start()
          }, 1_000)
      })
  }

  private async read(follow: boolean): Promise<void> {
    const generation = this.generation
    await this.refreshHosts()
    const agent = this.deps.agent()
    const { containers } = await agent.listContainers({ kindFilter: "" })
    const caddy = pickCaddyIngressContainer(
      containers.filter((c) => c.status === "running")
    )
    if (!caddy) throw new Error("Caddy ingress container not found")
    if (follow && (generation !== this.generation || !this.subscribers.size))
      return
    // A fixed tail across all sites loses quiet apps. Read by time instead.
    // Overlap the last second so requests during the handoff are not lost.
    const started = Date.now()
    const iterator = agent
      .containerLogs({
        containerId: caddy.id,
        follow,
        sinceUnix: Math.max(
          this.sinceUnix,
          Math.floor((started - HISTORY_MS) / 1000)
        ),
        tail: 0,
      })
      [Symbol.asyncIterator]()
    if (follow) this.iterator = iterator
    try {
      while (
        !follow ||
        (generation === this.generation && this.subscribers.size)
      ) {
        const next = await iterator.next()
        if (next.done) {
          if (!follow) this.sinceUnix = Math.floor(started / 1000)
          break
        }
        if (follow && generation !== this.generation) break
        if (follow) {
          const time = Date.parse(next.value.timestamp)
          if (Number.isFinite(time))
            this.sinceUnix = Math.max(this.sinceUnix, Math.floor(time / 1000))
        }
        const entry = parseCaddyRequest(next.value.line)
        if (!entry || entry.t <= Date.now() - HISTORY_MS) continue
        await this.refreshHosts()
        if (follow && generation !== this.generation) break
        const appId = requestApp(this.hosts, entry.host, entry.t)
        if (!appId) continue
        const ring = this.rings.get(appId) ?? []
        if (
          ring.some(
            (e) =>
              e.t === entry.t &&
              e.requestId === entry.requestId &&
              e.line === entry.line
          )
        )
          continue
        ring.push(entry)
        if (ring.length > MAX_REQUESTS) ring.shift()
        this.rings.delete(appId)
        this.rings.set(appId, ring)
        if (this.rings.size > 100)
          this.rings.delete(this.rings.keys().next().value!)
        if (!follow) continue
        for (const listener of this.subscribers.get(appId) ?? []) {
          try {
            listener(entry)
          } catch {
            /* A disconnected client must not stop the reader. */
          }
        }
      }
    } finally {
      if (follow && this.iterator === iterator) this.iterator = null
      if (!follow || generation === this.generation) void iterator.return?.()
    }
  }

  snapshot(appId: string, limit: number): Promise<Array<RequestLog>> {
    return this.replay(appId, limit)
  }
}

let shared: RequestLogs | undefined
export function getRequestLogs(db: Db): RequestLogs {
  return (shared ??= new RequestLogs({
    agent: getSharedAgent,
    loadHosts: async () => {
      const [primary, extra] = await Promise.all([
        db
          .select({
            appId: apps.id,
            host: apps.domain,
            createdAt: apps.created_at,
          })
          .from(apps),
        db
          .select({
            appId: domains.app_id,
            host: domains.hostname,
            createdAt: domains.created_at,
          })
          .from(domains),
      ])
      return [...primary, ...extra]
    },
  }))
}
