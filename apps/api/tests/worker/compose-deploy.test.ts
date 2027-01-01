// SPDX-License-Identifier: AGPL-3.0-only
import { beforeEach, expect, mock, test } from "bun:test"
import { EventEmitter } from "node:events"
import { status as GrpcStatus } from "@grpc/grpc-js"
import { builds } from "@ploydok/db"
import type { Db } from "@ploydok/db"

type Spec = {
  name: string
  image: string
  env: Record<string, string>
  updateOrder: string
  failureAction: string
  restartCondition: string
  resourceLimits: { cpu: number; memoryBytes: number; pidsLimit: number }
}
type Service = { spec: Spec; previous?: Spec; updated: boolean; polls: number }

/** Services as Swarm keeps them. An image named "bad" never becomes healthy. */
const services = new Map<string, Service>()
const calls: string[] = []
let removeFails = false

function grpcError(code: number, details: string) {
  return Object.assign(new Error(details), { code, details, metadata: undefined })
}
function rpc(handler: (req: any) => object) {
  return (req: unknown, ...rest: unknown[]) => {
    const callback = rest.at(-1) as (error: unknown, response?: object) => void
    try {
      callback(null, handler(req))
    } catch (error) {
      callback(error)
    }
    return {}
  }
}
const short = (name: string) => name.replace("ploydok-app-shop-app1-", "")
const task = (name: string, over: object) => ({
  id: `${name}-task`, serviceName: name, containerId: `${name}-container`, slot: 1,
  image: "", status: "running", nodeId: "node", error: "", desiredState: "running",
  running: true, exitCode: -1, state: "running", healthStatus: "none",
  matchesServiceSpec: true, ...over,
})
const client = {
  swarmEnsureSingleNode: rpc(() => {
    calls.push("swarm")
    return {}
  }),
  serviceCreate: rpc(({ spec }: { spec: Spec }) => {
    calls.push(`create ${short(spec.name)}`)
    if (services.has(spec.name)) throw grpcError(GrpcStatus.ALREADY_EXISTS, "name conflicts")
    services.set(spec.name, { spec, updated: false, polls: 0 })
    return { serviceId: spec.name, composeApplied: true }
  }),
  serviceUpdateImage: rpc(({ serviceName, spec }: { serviceName: string; spec: Spec }) => {
    calls.push(`update ${short(serviceName)}`)
    const current = services.get(serviceName)
    if (!current) throw grpcError(GrpcStatus.NOT_FOUND, "service not found")
    services.set(serviceName, { spec, previous: current.spec, updated: true, polls: 0 })
    return { warning: "" }
  }),
  serviceRollback: rpc(({ serviceName }: { serviceName: string }) => {
    calls.push(`rollback ${short(serviceName)}`)
    const current = services.get(serviceName)!
    services.set(serviceName, { spec: current.previous!, updated: true, polls: 0 })
    return {}
  }),
  serviceRemove: rpc(({ serviceName }: { serviceName: string }) => {
    calls.push(`remove ${short(serviceName)}`)
    if (removeFails) throw grpcError(GrpcStatus.UNAVAILABLE, "docker is busy")
    services.delete(serviceName)
    return {}
  }),
  listServiceTasks: rpc(({ serviceName }: { serviceName: string }) => {
    const service = services.get(serviceName)!
    const poll = ++service.polls
    const { image, restartCondition } = service.spec
    if (restartCondition === "none") {
      // The previous run stays listed, with exit code 0, until the new one starts.
      if (service.updated && poll === 1) {
        return {
          updateState: "updating",
          tasks: [task(serviceName, { matchesServiceSpec: false, running: false, state: "exited", exitCode: 0 })],
        }
      }
      calls.push(`finished ${short(serviceName)}`)
      return {
        updateState: service.updated ? "completed" : "",
        tasks: [task(serviceName, { running: false, state: "exited", exitCode: image === "bad" ? 1 : 0 })],
      }
    }
    if (image === "crash") {
      return {
        updateState: "",
        tasks: [task(serviceName, { containerId: `run-${poll}` }), task(serviceName, { running: false, state: "exited", exitCode: 137 })],
      }
    }
    if (image === "bad") {
      return {
        updateState: service.updated ? "paused" : "",
        updateMessage: "update paused due to failure",
        tasks: [task(serviceName, { running: false, state: "exited", exitCode: 1 })],
      }
    }
    return {
      updateState: service.updated ? "completed" : "",
      tasks: [task(serviceName, { healthStatus: "healthy" })],
    }
  }),
  containerLogs() {
    const stream = Object.assign(new EventEmitter(), { cancel() {} })
    queueMicrotask(() => {
      stream.emit("data", { line: "boom: missing QUEUE_URL" })
      stream.emit("end")
    })
    return stream
  },
  close() {},
}

let routeFails = false
const routes = new Map<
  string,
  { host: string; upstream?: { host: string; port: number }; root?: string }
>()
let liveSite: string | null = null
class Caddy {
  async getUpstream(id: string) { return routes.get(id)?.upstream ?? null }
  async getRouteHost(id: string) { return routes.get(id)?.host ?? null }
  async setUpstream(id: string, host: string, upstream: { host: string; port: number }) {
    routes.set(id, { host, upstream })
  }
  async upsertStaticRoute(route: { appId: string; host: string; root: string }) {
    routes.set(route.appId, { host: route.host, root: route.root })
  }
  async removeRoute(id: string) { routes.delete(id) }
}
const site = await import("../../src/worker/handlers/build-static")
mock.module("../../src/worker/handlers/build-static.js", () => ({
  ...site,
  currentStaticRelease: async () => liveSite,
}))
mock.module("../../src/caddy/client.js", () => ({ CaddyClient: Caddy }))
mock.module("../../src/caddy/app-middlewares.js", () => ({ appRouteMiddlewares: async () => ({}) }))
const routing = await import("../../src/domains/routing")
const lock = await import("../../src/worker/app-deploy-lock")
const resolver = await import("../../src/secrets/resolver")
const projects = await import("../../src/services/projects")
const attachment = await import("../../src/caddy/attachment")
const singletons = await import("../../src/debug/singletons")
const agentClient = await import("../../src/agent/client")
mock.module("../../src/agent/client.js", () => ({ ...agentClient, createAgentClient: () => client }))
mock.module("../../src/debug/singletons.js", () => ({ ...singletons, getSharedAgent: () => ({}) }))
mock.module("../../src/services/projects.js", () => ({
  ...projects,
  ensureProjectSwarmNetwork: async () => {
    calls.push("network")
    return "ploydok-swarm-proj-p1"
  },
}))
mock.module("../../src/caddy/attachment.js", () => ({
  ...attachment,
  ensureCaddyOnProjectNetwork: async () => {},
}))
mock.module("../../src/secrets/resolver.js", () => ({
  ...resolver,
  buildEnvForDeploy: async () => ({ QUEUE_URL: "redis://queue" }),
}))
mock.module("../../src/domains/routing.js", () => ({
  ...routing,
  // Aliases follow the upstream they are given; the real one reads the domains.
  syncAppDomainAliases: async (to: {
    upstream?: { host: string; port: number }
    static?: { root: string }
  }) => {
    routes.set("alias", {
      host: "alias.example.com",
      ...(to.upstream && { upstream: to.upstream }),
      ...(to.static && { root: to.static.root }),
    })
    return { updated: 1, errors: [] }
  },
  removeAppRoutes: async () => routes.clear(),
  publishHealthyAppRoute: async (opts: { applyRoute: () => Promise<void>; afterRoute: () => Promise<void> }) => {
    await opts.applyRoute()
    await opts.afterRoute()
    if (routeFails) throw new Error("caddy refused the route")
    return { routeApplied: true }
  },
}))
mock.module("../../src/worker/app-deploy-lock.js", () => ({
  ...lock,
  currentDeployLease: () => ({ appId: "app1", buildId: "build2", token: "token2" }),
  currentDeployLeaseCondition: () => undefined,
  fenceDeploySideEffect: async () => {},
  runOwnedDeployReconciliation: async (action: () => Promise<void>) => {
    await action()
    return true
  },
}))
process.env.MASTER_KEY ??= Buffer.alloc(32, 7).toString("base64")
const { sealComposeSource } = await import("../../src/services/release")
const { applyComposeRelease } = await import("../../src/worker/compose-deploy")

const app: Record<string, unknown> = {}
let online: { composeSource: string } | null = null
const db = {
  select: () => ({
    from: (table: unknown) => {
      const rows = { limit: async () => table === builds ? [{ commit_sha: "sha2", release: online }] : [{ app, owner_id: "owner1" }] }
      return { where: () => rows, innerJoin: () => ({ where: () => rows }) }
    },
  }),
  update: () => ({
    set: (values: object) => ({
      where: () => ({
        returning: async () => {
          Object.assign(app, values)
          return [{ id: "app1" }]
        },
      }),
    }),
  }),
} as unknown as Db

const compose = (images: { web?: string; worker?: string; db?: string; migrate?: string } = {}) => `
services:
  web:
    image: ${images.web ?? "web:1"}
    expose: [80]
    healthcheck: { test: ["CMD", "true"] }
    depends_on:
      migrate: { condition: service_completed_successfully }
  worker:
    image: ${images.worker ?? "worker:1"}
    healthcheck: { test: ["CMD", "true"] }
  db:
    image: ${images.db ?? "postgres:16"}
    healthcheck: { test: ["CMD", "true"] }
    volumes: ["data:/var/lib/postgresql/data"]
  migrate:
    image: ${images.migrate ?? "migrate:1"}
volumes:
  data:
`
const apply = (
  composeSource: string,
  images?: Record<string, string>,
  beforeApply?: (port: number | null) => Promise<void>
) =>
  applyComposeRelease({
    db, appId: "app1", composeSource, images, ...(beforeApply && { beforeApply }), onLog: () => {},
    timing: { pollMs: 1, stableMs: 5, timeoutMs: 60 },
  })
const imageOf = (service: string) => services.get(`ploydok-app-shop-app1-${service}`)?.spec.image

beforeEach(() => {
  services.clear()
  routes.clear()
  liveSite = null
  calls.length = 0
  routeFails = false
  removeFails = false
  online = null
  Object.assign(app, {
    current_build_id: null,
    id: "app1", slug: "shop", project_id: "p1", domain: "shop.example.com", replicas: 1,
    plan: "small", cpu_limit: null, mem_limit_bytes: null, pids_limit: null,
    cdn_mode: "off", runtime_port: 3000, swarm_service_name: null, swarm_service_names: null,
  })
})

test("a second deploy updates every service, databases stop first and jobs run again", async () => {
  const first = await apply(compose())
  expect(first.runtimeRef).toBe("ploydok-app-shop-app1-web")
  expect(first.entrypoint).toEqual({ name: "ploydok-app-shop-app1-web", port: 80 })
  calls.length = 0

  await apply(compose({ web: "web:2", db: "postgres:17" }))
  // An overlay network cannot exist before the Swarm.
  expect(calls.slice(0, 2)).toEqual(["swarm", "network"])
  expect(calls.filter((call) => call.startsWith("update")).sort()).toEqual([
    "update db", "update migrate", "update web", "update worker",
  ])
  // The result of the previous migration must not release the new web service.
  expect(calls.indexOf("finished migrate")).toBeLessThan(calls.indexOf("update web"))
  expect(calls.indexOf("finished migrate")).toBeGreaterThan(calls.indexOf("update migrate"))
  expect(imageOf("web")).toBe("web:2")
  const spec = (service: string) => services.get(`ploydok-app-shop-app1-${service}`)!.spec
  expect(spec("db").updateOrder).toBe("stop-first")
  expect(spec("web").updateOrder).toBe("start-first")
  expect(spec("migrate").failureAction).toBe("continue")
  expect(spec("worker").resourceLimits).toEqual({ cpu: 0.5, memoryBytes: 512 * 1024 * 1024, pidsLimit: 256 })
  expect(spec("worker").env).toMatchObject({
    PLOYDOK_APP_ID: "app1", PLOYDOK_BUILD_ID: "build2", PLOYDOK_COMMIT_SHA: "sha2", QUEUE_URL: "redis://queue",
  })
  expect(app).toMatchObject({ status: "running", swarm_service_name: "ploydok-app-shop-app1-web", runtime_port: 80 })
})

test("a custom plan without values stays unlimited", async () => {
  app.plan = "custom"
  await apply(compose())
  expect(services.get("ploydok-app-shop-app1-web")!.spec.resourceLimits).toEqual({ cpu: 0, memoryBytes: 0, pidsLimit: 0 })
})

test("a failing worker restores the running services and removes only the new ones", async () => {
  await apply(compose())
  calls.length = 0
  const before = { ...app }
  const next = compose({ web: "web:2", worker: "bad" }).replace(
    "volumes:\n  data:\n",
    "  cache:\n    image: redis:7\n    healthcheck: { test: [\"CMD\", \"true\"] }\nvolumes:\n  data:\n"
  )
  const error = await apply(next).catch((err: Error) => err)
  expect(String(error)).toContain('Compose service "worker" failed to start')
  expect(String(error)).toContain("boom: missing QUEUE_URL")
  expect(calls.filter((call) => call.startsWith("remove"))).toEqual(["remove cache"])
  expect(calls.filter((call) => call.startsWith("rollback")).sort()).toEqual([
    "rollback db", "rollback migrate", "rollback web", "rollback worker",
  ])
  expect(imageOf("web")).toBe("web:1")
  expect(imageOf("worker")).toBe("worker:1")
  expect(app).toEqual(before)
})

test("a worker that crashes in a loop fails the first deploy", async () => {
  const source = compose({ worker: "crash" }).replace(
    'image: crash\n    healthcheck: { test: ["CMD", "true"] }',
    "image: crash"
  )
  await expect(apply(source)).rejects.toThrow(/"worker" failed to start: it keeps restarting/)
  expect(services.size).toBe(0)
})

test("a route failure restores the previous stack, its route and its aliases", async () => {
  routeFails = true
  await expect(apply(compose())).rejects.toThrow("caddy refused the route")
  expect(routes.size).toBe(0)
  expect(app.swarm_service_names).toBeNull()

  routeFails = false
  await apply(compose())
  routeFails = true
  await expect(apply(compose({ web: "web:2" }).replace("[80]", "[8080]"))).rejects.toThrow()
  const upstream = { host: "ploydok-app-shop-app1-web", port: 80 }
  expect(routes.get("app1")).toEqual({ host: "shop.example.com", upstream })
  expect(routes.get("alias")?.upstream).toEqual(upstream)
  await expect(apply(compose({ web: "web:2" }))).rejects.toThrow("caddy refused the route")
  expect(imageOf("web")).toBe("web:1")
})

test("a static site stays online when its first deploy as a stack fails", async () => {
  const root = site.caddyStaticRootForApp("app1")
  routes.set("app1", { host: "shop.example.com", root })
  liveSite = "release-1"
  routeFails = true
  await expect(apply(compose())).rejects.toThrow("caddy refused the route")
  expect(routes.get("app1")).toEqual({ host: "shop.example.com", root })
  expect(routes.get("alias")?.root).toBe(root)
})

test("services left by an interrupted deploy are updated, not refused", async () => {
  await apply(compose())
  Object.assign(app, { swarm_service_name: null, swarm_service_names: null })
  await apply(compose({ web: "web:2" }))
  expect(imageOf("web")).toBe("web:2")
})

test("a service removed from the file goes away after success and is retried", async () => {
  await apply(compose())
  online = { composeSource: await sealComposeSource(compose()) }
  const source = compose().replace(/  worker:[\s\S]*?(?=  db:)/, "")
  removeFails = true
  await apply(source)
  expect(app.swarm_service_names).toContain("ploydok-app-shop-app1-worker")
  removeFails = false
  await apply(source)
  expect(services.has("ploydok-app-shop-app1-worker")).toBe(false)
  expect(app.swarm_service_names).not.toContain("ploydok-app-shop-app1-worker")
})

test("two services whose short names collide are refused before any change", async () => {
  const source = "services:\n  background-worker-high:\n    image: a\n  background-worker-hilow:\n    image: b\n"
  await expect(apply(source)).rejects.toThrow("first 20 characters")
  expect(calls).toEqual(["swarm", "network"])
})

test("pinned images replace the tags of the file, and the live build is recorded", async () => {
  await apply(compose(), { web: "web:1@sha256:abc" })
  expect(imageOf("web")).toBe("web:1@sha256:abc")
  expect(imageOf("worker")).toBe("worker:1")
  expect(app.current_build_id).toBe("build2")
})

test("a renamed service cannot take over a volume that the old one still writes to", async () => {
  await apply(compose())
  // An older version did not record the file: any removed service may own it.
  const taken = compose().replace(/  db:[\s\S]*?(?=  migrate:)/, "")
    .replace("  worker:", '  worker:\n    volumes: ["data:/data"]')
  await expect(apply(taken)).rejects.toThrow('Compose service "worker" takes over a volume')
  online = { composeSource: await sealComposeSource(compose()) }
  calls.length = 0
  await expect(apply(compose().replace("  db:", "  database:"))).rejects.toThrow(
    'Compose service "database" takes over a volume'
  )
  expect(calls).toEqual(["swarm", "network"])
  expect(services.has("ploydok-app-shop-app1-db")).toBe(true)

  // Same for a service that already exists, even when the old one stays.
  const moved = compose().replace('    volumes: ["data:/var/lib/postgresql/data"]\n', "")
    .replace("  db:", '    volumes: ["data:/data"]\n  db:')
  await expect(apply(moved)).rejects.toThrow('Compose service "worker" takes over a volume')

  // Its own files are not shared with the old service.
  await apply(compose().replace("  db:", "  database:").replaceAll("data:", "fresh:"))
  expect(services.has("ploydok-app-shop-app1-db")).toBe(false)
})

test("services are named on the app before the first one exists", async () => {
  const seen: unknown[] = []
  await apply(compose(), undefined, async (port) => {
    seen.push(port, calls.some((call) => call.startsWith("create")))
    // From here, only the names can lead a deletion to a task without container.
    const create = client.serviceCreate
    client.serviceCreate = (...args) => {
      seen.push((app.swarm_service_names as string[]).length)
      client.serviceCreate = create
      return create(...args)
    }
  })
  expect(seen).toEqual([80, false, 4])
})
