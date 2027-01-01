// SPDX-License-Identifier: AGPL-3.0-only
//
// What a deployment leaves behind: the artifact, the recorded release and the
// app status. The database and every external system are replaced.
import { afterAll, afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { apps, builds } from "@ploydok/db"
import type { Db } from "@ploydok/db"
import * as dbQueries from "@ploydok/db/queries"
import * as singletons from "../../../src/debug/singletons"
import { env } from "../../../src/env"
import * as installTokens from "../../../src/github/installation-tokens"
import * as notify from "../../../src/notify/index"
import * as commitStatus from "../../../src/providers/commit-status"
import * as secrets from "../../../src/secrets/resolver"
import * as frameworkEnv from "../../../src/services/framework-env"
import { openComposeSource } from "../../../src/services/release"
import * as advisories from "../../../src/advisories/service"
import * as lock from "../../../src/worker/app-deploy-lock"
import * as buildkit from "../../../src/worker/buildkit"
import * as composeDeploy from "../../../src/worker/compose-deploy"
import * as composeSwarm from "../../../src/worker/compose-swarm"
import * as detect from "../../../src/worker/detect"
import * as gitMod from "../../../src/worker/git"
import * as hooks from "../../../src/worker/hooks"
import * as nixpacks from "../../../src/worker/nixpacks"
import * as queueClaim from "../../../src/worker/queue-claim"
import * as queueEnqueue from "../../../src/worker/queue-enqueue"
import { cleanupQueue, logArchiveQueue } from "../../../src/worker/queues"
import * as registry from "../../../src/worker/registry"
import * as repositoryTargets from "../../../src/worker/repository-targets"
import * as swarmRunner from "../../../src/worker/swarm-runner"
import * as buildStatic from "../../../src/worker/handlers/build-static"
import { handleDeploy } from "../../../src/worker/handlers/deploy"
import * as scanImage from "../../../src/worker/handlers/scan-image"

const SHA = "c".repeat(40)
const DIGEST = `sha256:${"d".repeat(64)}`
const COMPOSE = `services:\n  web:\n    image: nginx:1\n    ports: ["80"]\n`

type Row = Record<string, unknown>

/** One app row, updated in place, and the last values written to its build. */
function fakeDb(app: Row, newestBuild: Row | null) {
  const build: Row = {}
  const select = () => {
    let table: unknown
    const rows = () => {
      if (table === apps) return [{ ...app }]
      // Read by the terminal write, then by the settled status.
      if (table === builds) return [{ status: "running", ...newestBuild }]
      return []
    }
    const query = {
      from: (source: unknown) => ((table = source), query),
      innerJoin: () => query,
      where: () => query,
      orderBy: () => query,
      limit: async () => rows(),
      then: (resolve: (value: unknown) => unknown) => resolve(rows()),
    }
    return query
  }
  const update = (table: unknown) => ({
    set: (values: Row) => {
      Object.assign(table === apps ? app : build, values)
      return {
        where: () =>
          Object.assign(Promise.resolve([]), { returning: async () => [{ id: "x" }] }),
      }
    },
  })
  return { db: { select, update } as unknown as Db, app, build }
}

const spies: Array<{ mockRestore: () => void }> = []
function stub<T extends { mockRestore: () => void }>(spy: T): T {
  spies.push(spy)
  return spy
}

let workspace: string
const appIds: string[] = []

function setup(overrides: Row = {}, newestBuild: Row | null = null) {
  const id = `release-${crypto.randomUUID()}`
  appIds.push(id)
  const state = fakeDb(
    {
      id,
      project_id: "project",
      owner_id: "owner",
      name: "app",
      slug: "app",
      status: "pending",
      git_provider: "github",
      github_installation_id: "1",
      repo_full_name: "owner/repo",
      branch: "main",
      build_method: "nixpacks",
      container_id: null,
      swarm_service_name: null,
      runtime_mode: "swarm",
      current_build_id: "previous-build",
      runtime_port: 8080,
      healthcheck_path: "/ready",
      healthcheck_port: null,
      framework_preset: null,
      root_dir: null,
      dockerfile_path: null,
      nixpacks_config_path: null,
      node_version: null,
      install_command: null,
      build_command: null,
      start_command: "node server.js",
      static_output_dir: null,
      domain: null,
      hooks_pre_deploy: null,
      hooks_post_deploy: null,
      ...overrides,
    },
    newestBuild
  )
  const deploy = (buildId: string) => {
    stub(spyOn(queueClaim, "claimQueuedRow")).mockResolvedValue({
      id: buildId,
      app_id: id,
      commit_sha: SHA,
      commit_message: null,
      requested_by_user_id: null,
      source: "webhook:github",
      image_tag: null,
      image_update_from_digest: null,
      image_update_to_digest: null,
      image_update_previous_status: null,
      queued_at: new Date(),
      claimed_at: new Date(),
    } as never)
    return handleDeploy(state.db, {
      id: "job",
      payload: JSON.stringify({ buildId }),
      attempts: 2,
      max_attempts: 2,
    })
  }
  return { ...state, id, deploy }
}

beforeEach(async () => {
  workspace = await mkdtemp(path.join(os.tmpdir(), "ploydok-release-"))
  stub(spyOn(lock, "currentDeployLease")).mockReturnValue({
    appId: "app",
    buildId: "build",
    token: "token",
  })
  stub(spyOn(dbQueries, "updateBuildStatus")).mockResolvedValue(null as never)
  stub(spyOn(installTokens, "getInstallationAccess")).mockResolvedValue({
    token: "token",
    urls: { web: "https://github.com", api: "https://api.github.com" },
  })
  stub(spyOn(gitMod, "cloneRepo")).mockResolvedValue({
    workspacePath: workspace,
    headSha: SHA,
  })
  stub(spyOn(repositoryTargets, "resolveRepositoryRoot")).mockResolvedValue(null)
  stub(spyOn(frameworkEnv, "ensureFrameworkEnvVars")).mockResolvedValue({
    injected: [],
    skipped: [],
    repaired: [],
  })
  stub(spyOn(secrets, "buildEnvPairForDeploy")).mockResolvedValue({
    build: {},
    runtime: {},
  })
  stub(spyOn(secrets, "buildEnvForDeploy")).mockResolvedValue({})
  stub(spyOn(registry, "diskGuard")).mockResolvedValue(undefined)
  stub(spyOn(nixpacks, "nixpacksPlan")).mockResolvedValue(null as never)
  stub(spyOn(nixpacks, "nixpacksBuild")).mockResolvedValue({
    contextDir: path.join(workspace, "generated"),
    dockerfile: path.join(workspace, "generated", "Dockerfile"),
  })
  stub(spyOn(buildkit, "buildImage")).mockResolvedValue({} as never)
  stub(spyOn(swarmRunner, "runSwarmDeploy")).mockResolvedValue({
    serviceName: "svc",
    runtimeRef: "svc",
    routeApplied: true,
  })
  stub(spyOn(singletons, "getSharedAgent")).mockReturnValue({
    registryImageDigest: async () => ({ digest: DIGEST }),
  } as never)
  stub(spyOn(notify, "dispatch")).mockResolvedValue(undefined as never)
  stub(spyOn(commitStatus, "postCommitStatusForApp")).mockResolvedValue(
    undefined as never
  )
  stub(spyOn(advisories, "captureAppManifests")).mockResolvedValue(undefined as never)
  stub(spyOn(scanImage, "enqueueImageScan")).mockResolvedValue(undefined as never)
  stub(spyOn(queueEnqueue, "enqueueWithDbRow")).mockResolvedValue({} as never)
  stub(spyOn(cleanupQueue, "add")).mockResolvedValue({} as never)
  stub(spyOn(logArchiveQueue, "add")).mockResolvedValue({} as never)
})

afterEach(async () => {
  for (const spy of spies.splice(0)) spy.mockRestore()
  await rm(workspace, { recursive: true, force: true })
})

afterAll(async () => {
  for (const id of appIds) {
    await rm(path.join(env.PLOYDOK_BUILD_DIR, id), { recursive: true, force: true })
  }
})

function detected(method: "nixpacks" | "static" | "compose") {
  stub(spyOn(detect, "detectBuildMethod")).mockResolvedValue({ method } as never)
}

describe("recorded releases", () => {
  it("gives two builds of one commit their own image and records what is online", async () => {
    detected("nixpacks")
    const run = setup()
    await run.deploy("b1")
    expect(run.build).toMatchObject({
      status: "succeeded",
      runtime_ref: "svc",
      release: { runtimePort: 8080, healthcheckPath: "/ready" },
    })
    await run.deploy("b2")

    const images = (
      swarmRunner.runSwarmDeploy as unknown as {
        mock: { calls: Array<[{ imageRef: string }]> }
      }
    ).mock.calls.map(([options]) => options.imageRef.split(":").at(-1))
    expect(images).toEqual([`${SHA}-b1`, `${SHA}-b2`])
    expect(gitMod.cloneRepo).toHaveBeenCalledWith(expect.objectContaining({ sha: SHA }))
  })

  it("runs and records a mutable image tag by digest", async () => {
    const run = setup({ git_provider: "image", image_ref: "nginx:latest", track_latest: true })
    await run.deploy("b1")
    expect(swarmRunner.runSwarmDeploy).toHaveBeenCalledWith(
      expect.objectContaining({ imageRef: `nginx:latest@${DIGEST}` })
    )
    expect(run.app.last_image_digest).toBe(DIGEST)
  })

  it("records the running service of a Compose stack and runs its hooks", async () => {
    detected("compose")
    stub(spyOn(composeSwarm, "readComposeFileFromWorkspace")).mockResolvedValue({
      filename: "compose.yml",
      contents: COMPOSE,
    } as never)
    stub(spyOn(composeDeploy, "applyComposeRelease")).mockResolvedValue({
      serviceNames: ["stack-web"],
      entrypoint: { name: "stack-web", port: 80 },
      runtimeRef: "stack-web",
    })
    const pre = stub(spyOn(hooks, "runPreDeployHook")).mockResolvedValue(undefined)
    const post = stub(spyOn(hooks, "runPostDeployHook")).mockResolvedValue({
      ok: false,
      error: "boom",
    })
    const run = setup({
      build_method: "compose",
      hooks_pre_deploy: "migrate",
      hooks_post_deploy: "warm",
    })
    await run.deploy("b1")

    for (const hook of [pre, post]) {
      expect(hook.mock.calls[0]?.[0]).toMatchObject({ imageRef: `nginx:1@${DIGEST}` })
    }
    expect(run.build).toMatchObject({
      status: "succeeded_with_warning",
      post_deploy_error: "boom",
      runtime_ref: "stack-web",
      release: { runtimePort: 80, composeImages: { web: `nginx:1@${DIGEST}` } },
    })
    // A Compose file can carry inline credentials: only a sealed copy is kept.
    const { composeSource } = run.build.release as { composeSource: string }
    expect(composeSource).not.toContain("nginx")
    expect(await openComposeSource(composeSource)).toBe(COMPOSE)
  })

  it("records the directory of a static release", async () => {
    detected("static")
    stub(spyOn(buildStatic, "dispatchStaticDeploy")).mockImplementation(
      async (appId, sha) => ({
        appId,
        sha,
        installedAt: "",
        currentSymlink: path.join(workspace, "current"),
        shaDir: path.join(workspace, sha),
        previousSha: null,
      })
    )
    const run = setup({ build_method: "static" })
    await run.deploy("b1")
    expect(run.build.release).toMatchObject({ staticRelease: `${SHA}-b1` })
    expect(run.app).toMatchObject({ status: "serving", current_build_id: "b1" })
  })

  it("records what is online before a post-deploy hook that gets cancelled", async () => {
    detected("nixpacks")
    const run = setup({ hooks_post_deploy: "warm" })
    let cancelled = false
    stub(spyOn(hooks, "runPostDeployHook")).mockImplementation(async () => {
      expect(run.app.current_build_id).toBe("b1")
      cancelled = true
      return { ok: true }
    })
    stub(spyOn(lock, "fenceDeploySideEffect")).mockImplementation(async () => {
      if (cancelled) throw new lock.DeployCancelledError()
    })
    await expect(run.deploy("b1")).rejects.toThrow("cancelled")
    expect(run.build).toEqual({
      build_method: "nixpacks",
      commit_sha: SHA,
      runtime_ref: "svc",
      release: expect.objectContaining({ runtimePort: 8080 }),
    })
    expect(run.app.current_build_id).toBe("b1")
  })
})

describe("app status after an unfinished deployment", () => {
  it("keeps a static site serving when its queued redeploy fails", async () => {
    detected("static")
    stub(spyOn(buildStatic, "currentStaticRelease")).mockResolvedValue("previous")
    stub(spyOn(buildStatic, "dispatchStaticDeploy")).mockRejectedValue(
      new Error("build failed")
    )
    const run = setup({ build_method: "static" }, { build_method: "static" })
    await expect(run.deploy("b1")).rejects.toThrow("build failed")
    expect(run.app.status).toBe("serving")
  })

  it("restores the previous site when cancelled after publication", async () => {
    detected("static")
    stub(spyOn(buildStatic, "currentStaticRelease")).mockResolvedValue("previous")
    const promote = stub(spyOn(buildStatic, "promoteStaticRelease")).mockResolvedValue(undefined)
    stub(spyOn(buildStatic, "dispatchStaticDeploy")).mockImplementation(
      async (appId, sha) => ({
        appId,
        sha,
        installedAt: "",
        currentSymlink: "",
        shaDir: "",
        previousSha: "previous",
      })
    )
    const run = setup({ build_method: "static" }, { build_method: "static" })
    stub(spyOn(lock, "fenceDeploySideEffect")).mockImplementation(async () => {
      if (run.app.status === "serving") throw new lock.DeployCancelledError()
    })
    await expect(run.deploy("b1")).rejects.toThrow("cancelled")
    expect(promote).toHaveBeenCalledWith(run.id, "previous")
    expect(run.app).toMatchObject({
      status: "serving",
      current_build_id: "previous-build",
    })
  })

  it("does not stay building when cancelled after inferring a start command", async () => {
    detected("nixpacks")
    await Bun.write(path.join(workspace, "requirements.txt"), "fastapi\nuvicorn\n")
    await Bun.write(path.join(workspace, "main.py"), "app = FastAPI()\n")
    stub(spyOn(registry, "diskGuard")).mockRejectedValue(new lock.DeployCancelledError())
    const run = setup({ start_command: null, swarm_service_name: "svc" })
    await expect(run.deploy("b1")).rejects.toThrow("cancelled")
    expect(run.app.start_command).toBeTruthy()
    expect(run.app.status).toBe("running")
  })
})
