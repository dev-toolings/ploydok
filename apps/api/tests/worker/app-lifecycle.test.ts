// SPDX-License-Identifier: AGPL-3.0-only
import { beforeEach, describe, expect, it, mock } from "bun:test"
import { apps, builds, type BuildRelease, type Db } from "@ploydok/db"

type Row = Record<string, unknown>

let app: Row
let history: Row[]
let running: Row | null
let leaseFree: boolean
let liveStatic: string | null
let failure: Error | null
let tagReused: boolean
const calls: string[] = []
const deploys: Row[] = []
const promoted: string[] = []

mock.module("../../src/worker/app-deploy-lock.js", () => ({
  currentDeployLease: () => ({ appId: "app-1", buildId: "b", token: "mine" }),
  currentDeployLeaseCondition: () => undefined,
  DeployLeaseLostError: class extends Error {},
  fenceDeploySideEffect: async () => {},
  runOwnedDeployReconciliation: async (action: () => Promise<void>) => action(),
  withRoutingDeployLease: async (
    _db: unknown,
    _appId: string,
    buildId: string,
    task: () => Promise<unknown>
  ) => {
    if (!leaseFree) return null
    calls.push(`lease ${buildId}`)
    return task()
  },
}))
mock.module("../../src/services/runtime-containers.js", () => ({ imageRepoForApp: () => "app" }))
mock.module("../../src/worker/swarm-runner.js", () => ({
  loadRuntimeEnv: async () => ({ KEY: "now" }),
  runSwarmDeploy: async (opts: Row) => {
    calls.push(`deploy ${opts.imageRef}`)
    deploys.push(opts)
    if (failure) throw failure
    app.status = "running"
    return { serviceName: "svc", runtimeRef: "svc", routeApplied: true }
  },
  scaleSwarmApp: async () => {},
  stopSwarmApp: async () => {
    calls.push("stop")
  },
}))
mock.module("../../src/worker/compose-deploy.js", () => ({
  applyComposeRelease: async (opts: Row) => {
    calls.push(`compose ${opts.composeSource}`)
    deploys.push(opts)
    return { serviceNames: ["svc"], entrypoint: null, runtimeRef: "svc" }
  },
}))
mock.module("../../src/worker/handlers/build-static.js", () => ({
  caddyStaticRootForApp: () => "/srv/app-1/current",
  currentStaticRelease: async () => liveStatic,
  promoteStaticRelease: async (_appId: string, name: string) => {
    promoted.push(name)
  },
}))
class Collision extends Error {
  readonly code = "DOMAIN_CONFLICT"
}
mock.module("../../src/domains/availability.js", () => ({
  DomainCollisionError: Collision,
  assertDomainAvailable: async (_db: unknown, hostname: string) => {
    if (hostname === "taken.example.test") throw new Collision("Hostname is already in use")
  },
}))
mock.module("../../src/services/runtime-build.js", () => ({
  createRunningBuildLookup: () => async () => running,
  recordCurrentBuild: async (_db: unknown, _appId: string, buildId: string) => {
    running = history.find((row) => row.id === buildId) ?? running
  },
}))

process.env.MASTER_KEY ??= Buffer.alloc(32, 7).toString("base64")
const { sealComposeSource } = await import("../../src/services/release")
const { restartRelease, rollbackToBuild, stopRelease } = await import(
  "../../src/worker/app-lifecycle"
)

/** Answers by table. Filters are covered by the Postgres route tests. */
const db = {
  select: (fields?: Row) => ({
    from: (table: unknown) => {
      const query = {
        innerJoin: () => query,
        where: () => query,
        orderBy: async () => history,
        // Single builds are only read by the id of the live one.
        limit: async () =>
          fields && "reused_by" in fields
            ? tagReused ? [{ reused_by: "later" }] : []
            : table === apps
            ? [{ app: { ...app }, owner_id: "owner-1" }]
            : table === builds && running
              ? [running]
              : [],
      }
      return query
    },
  }),
  update: (table: unknown) => ({
    set: (values: Row) => ({
      where: () => {
        if (table === apps) {
          Object.assign(app, values)
          if (values.status) calls.push(`status ${values.status}`)
        }
        return Object.assign(Promise.resolve([]), {
          returning: async () => [{ id: "app-1" }],
        })
      },
    }),
  }),
  transaction: async (run: (tx: unknown) => Promise<unknown>) => run(db),
} as unknown as Db

const release = (extra: Partial<BuildRelease> = {}) =>
  ({ runtimePort: 4000, healthcheckPath: "/live", ...extra }) as BuildRelease
const build = (id: string, extra: Row = {}): Row => ({
  id,
  status: "succeeded",
  build_method: "nixpacks",
  image_tag: `app:${id}`,
  release: release(),
  commit_sha: `sha-${id}`,
  runtime_ref: "svc",
  routing_domain: null,
  ...extra,
})

beforeEach(() => {
  calls.length = 0
  deploys.length = 0
  promoted.length = 0
  app = {
    id: "app-1", status: "running", runtime_mode: "swarm", domain: null,
    swarm_service_name: "svc", container_id: null, git_provider: "github",
  }
  history = [build("new"), build("mid"), build("old")]
  running = history[1]!
  leaseFree = true
  liveStatic = null
  failure = null
  tagReused = false
})

describe("restartRelease", () => {
  it("re-applies the running image with its own settings and the current environment", async () => {
    let started = false
    await restartRelease(db, "app-1", { onStart: () => { started = true } })
    expect(started).toBe(true)
    expect(calls).toEqual(["lease mid", "status restarting", "deploy app:mid"])
    expect(deploys[0]).toMatchObject({ release: release(), env: {
      KEY: "now", PLOYDOK_APP_ID: "app-1", PLOYDOK_BUILD_ID: "mid", PLOYDOK_COMMIT_SHA: "sha-mid",
    } })
    expect(app.status).toBe("running")
  })

  it("restores the previous status when the rollout fails", async () => {
    failure = new Error("unhealthy")
    await expect(restartRelease(db, "app-1")).rejects.toThrow("unhealthy")
    expect(calls.slice(1)).toEqual([
      "status restarting", "deploy app:mid", "status running",
    ])
  })

  it("creates a stopped app again from the recorded build, else from the newest success", async () => {
    Object.assign(app, { status: "stopped", swarm_service_name: null })
    await restartRelease(db, "app-1")
    expect(calls).toContain("deploy app:mid")

    calls.length = 0
    running = null
    await restartRelease(db, "app-1")
    expect(calls).toContain("deploy app:new")
    expect(running).toMatchObject({ id: "new" })
  })

  it("re-applies a live build that was cancelled during its last hook", async () => {
    running = build("cancelled", { status: "cancelled" })
    await restartRelease(db, "app-1")
    expect(calls).toEqual([
      "lease cancelled", "status restarting", "deploy app:cancelled",
    ])
  })

  it("restarts a crashed app whose tasks no longer name a build", async () => {
    running = null
    await restartRelease(db, "app-1")
    expect(calls).toContain("deploy app:new")
  })

  it("changes nothing while another operation owns the app", async () => {
    leaseFree = false
    await expect(restartRelease(db, "app-1")).rejects.toMatchObject({
      status: 409, code: "APP_BUSY",
    })
    expect(calls).toEqual([])
  })

  it("refuses a static site and an app that never deployed", async () => {
    const site = build("site", { build_method: "static", image_tag: null, runtime_ref: null })
    history = [site]
    running = site
    await expect(restartRelease(db, "app-1")).rejects.toMatchObject({
      status: 409, code: "RESTART_NOT_APPLICABLE",
    })
    history = []
    running = null
    await expect(restartRelease(db, "app-1")).rejects.toMatchObject({
      code: "NO_SUCCESSFUL_BUILD",
    })
    expect(calls).toEqual([])
  })

  it("re-plans the recorded Compose file", async () => {
    const stack = build("stack", {
      build_method: "compose", image_tag: null,
      release: release({
        composeSource: await sealComposeSource("services: {}"),
        composeImages: { web: "web:1@sha256:abc" },
      }),
    })
    history = [stack]
    running = stack
    await restartRelease(db, "app-1")
    expect(calls).toContain("compose services: {}")
    expect(deploys[0]).toMatchObject({ images: { web: "web:1@sha256:abc" } })
  })
})

describe("rollbackToBuild", () => {
  it("defaults to the newest version that is not running and has another image", async () => {
    history = [build("again", { image_tag: "app:mid" }), build("new"), history[1]!]
    running = history[2]!
    await rollbackToBuild(db, "app-1")
    expect(calls).toEqual(["lease new", "deploy app:new"])
    expect(deploys[0]).toMatchObject({ requireImage: true, release: release() })
  })

  it("restores the hostname of the version, unless another app took it", async () => {
    app.domain = "next.example.test"
    history[0]!.routing_domain = "past.example.test"
    history[2]!.routing_domain = "taken.example.test"
    await rollbackToBuild(db, "app-1", "new")
    expect(deploys[0]).toMatchObject({ imageRef: "app:new", hostname: "past.example.test" })

    calls.length = 0
    await expect(rollbackToBuild(db, "app-1", "old")).rejects.toMatchObject({
      status: 409, code: "DOMAIN_CONFLICT",
    })
    expect(calls).toEqual(["lease old"])
  })

  it("fails when the image cannot be applied instead of reporting another version", async () => {
    failure = new Error("Image app:old is no longer available")
    await expect(rollbackToBuild(db, "app-1", "old")).rejects.toThrow("no longer available")
    expect(app.status).toBe("running")
  })

  it("refuses when there is no earlier version or the build is not a success", async () => {
    history = [history[1]!]
    await expect(rollbackToBuild(db, "app-1")).rejects.toMatchObject({
      code: "NO_ROLLBACK_TARGET",
    })
    await expect(rollbackToBuild(db, "app-1", "failed")).rejects.toMatchObject({
      code: "INVALID_BUILD_STATUS",
    })
    expect(calls).toEqual([])
  })

  it("refuses a version whose tag a later deployment reused", async () => {
    history = [build("new", { image_tag: "app:same" }), build("old", { image_tag: "app:same" })]
    running = history[0]!
    tagReused = true
    await expect(rollbackToBuild(db, "app-1", "old")).rejects.toMatchObject({
      status: 409, code: "RELEASE_NOT_RECORDED",
    })
    expect(deploys).toEqual([])
  })

  it("refuses a version whose exact image was never known", async () => {
    // The app was built from an image, whatever its source is today.
    history[2]!.image_tag = "nginx:latest"
    await expect(rollbackToBuild(db, "app-1", "old")).rejects.toMatchObject({
      code: "RELEASE_NOT_RECORDED",
    })
    history[2]!.image_tag = "nginx:latest@sha256:1"
    await rollbackToBuild(db, "app-1", "old")
    expect(deploys).toHaveLength(1)

    const stack = (id: string, image: string) => build(id, {
      build_method: "compose", image_tag: null,
      release: release({ composeSource: "sealed", composeImages: { web: image } }),
    })
    history = [stack("two", "web:2@sha256:2"), stack("one", "web:1")]
    running = history[0]!
    await expect(rollbackToBuild(db, "app-1", "one")).rejects.toMatchObject({
      code: "RELEASE_NOT_RECORDED",
    })
  })

  it("is what the next restart re-applies, even when both builds share an image", async () => {
    const past = release({ runtimePort: 1111 })
    history = [build("new", { image_tag: "app:same@sha256:1" }), build("old", { image_tag: "app:same@sha256:1", release: past })]
    running = history[0]!
    await rollbackToBuild(db, "app-1", "old")
    await restartRelease(db, "app-1")
    expect(deploys.map((deploy) => deploy.release)).toEqual([past, past])
  })

  it("puts a past static release back online", async () => {
    const site = (id: string) =>
      build(id, {
        build_method: "static", image_tag: null, runtime_ref: null,
        release: release({ staticRelease: `dir-${id}` }),
      })
    Object.assign(app, { status: "serving", swarm_service_name: null })
    history = [site("two"), site("one")]
    running = history[0]!
    liveStatic = "dir-two"
    await rollbackToBuild(db, "app-1")
    expect(promoted).toEqual(["dir-one"])
    expect(running).toMatchObject({ id: "one" })
    expect(app.status).toBe("serving")
  })
})

describe("stopRelease", () => {
  it("runs under the lease of the running build", async () => {
    await stopRelease(db, "app-1")
    expect(calls).toEqual(["lease mid", "stop"])
  })

  it("never replaces the status of an app being deleted", async () => {
    history = []
    running = null
    app.status = "deleting"
    await expect(stopRelease(db, "app-1")).rejects.toMatchObject({ code: "APP_BUSY" })
    expect(calls).toEqual([])
  })

  it("stops an app that has no successful build to lease", async () => {
    history = []
    running = null
    await stopRelease(db, "app-1")
    expect(calls).toEqual(["stop"])
  })
})
