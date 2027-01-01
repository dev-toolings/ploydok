// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Unit tests for handleDeleteApp (Wave 2 DB-anchored queue).
 *
 * Tests schema validation and graceful error handling.
 */
import { describe, it, expect, mock, beforeEach, spyOn } from "bun:test"

// Image removal retries while a container still references the image.
Bun.env["PLOYDOK_IMAGE_REMOVE_RETRY_MS"] = "1"
import {
  app_delete_jobs,
  app_deploy_leases,
  apps,
  builds,
  databases,
  preview_deployments,
  projects,
  services,
} from "@ploydok/db"
import * as queueClaimMod from "../../../src/worker/queue-claim"
import * as queueAuditMod from "../../../src/worker/queue-audit"
import * as appVolumesMod from "../../../src/services/app-volumes"
import * as registryMod from "../../../src/worker/registry"
import * as singletonsMod from "../../../src/debug/singletons"
import * as agentClientMod from "../../../src/agent/client"
import * as routingMod from "../../../src/domains/routing"
import * as previewTeardownMod from "../../../src/worker/handlers/preview-teardown"
import { env } from "../../../src/env"
import { mkdtemp, mkdir, writeFile, access, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

import { resetCaddyIdCache } from "../../../src/caddy/attachment"

const stopSwarmAppMock = mock(async () => {})
const stopAppMock = mock(async () => {})

const containersGoneMock = mock(async () => ({ gone: true, remaining: [] as string[] }))

mock.module("../../../src/worker/swarm-runner.js", () => ({
  runtimeServiceName: (app: { id: string; slug: string }) => `ploydok-app-${app.slug}-${app.id}`,
  stopSwarmApp: stopSwarmAppMock,
  waitForAppContainersGone: containersGoneMock,
}))

mock.module("../../../src/worker/runner.js", () => ({
  stopApp: stopAppMock,
}))

function createMockDb(options?: {
  failDelete?: boolean
  appProjectId?: string
  projectNetworkName?: string | null
  projectSwarmNetworkName?: string | null
  remainingAppIds?: string[]
  databaseIds?: string[]
  serviceIds?: string[]
  /** Number of reads that still see a deployment holding the app. */
  leaseReads?: number
  /** Pull request numbers of the active previews. */
  previews?: number[]
}) {
  const updateCalls: Array<{ table: unknown; values: unknown }> = []

  const select = mock((selection: Record<string, unknown>) => ({
    from: mock((table: unknown) => ({
      where: mock(() => ({
        for: async () => [],
        then: (resolve: (rows: unknown[]) => void) =>
          resolve(
            table === preview_deployments
              ? (options?.previews ?? []).map((prNumber) => ({ prNumber }))
              : []
          ),
        limit: mock(async () => {
          if (table === apps && "slug" in selection) return [{ id: "abc", slug: "shop" }]

          if (
            table === apps &&
            Object.prototype.hasOwnProperty.call(selection, "project_id") &&
            options?.appProjectId
          ) {
            return [{ project_id: options.appProjectId }]
          }

          if (table === apps) {
            return (options?.remainingAppIds ?? []).map((id) => ({ id }))
          }

          if (table === app_deploy_leases) {
            if (!options?.leaseReads) return []
            options.leaseReads--
            return [{ app_id: "app" }]
          }

          if (table === projects) {
            return options && "projectNetworkName" in options
              ? [{ network_name: options.projectNetworkName, swarm_network_name: options.projectSwarmNetworkName }]
              : []
          }

          if (table === databases) {
            return (options?.databaseIds ?? []).map((id) => ({ id }))
          }

          if (table === services) {
            return (options?.serviceIds ?? []).map((id) => ({ id }))
          }

          return []
        }),
      })),
    })),
  }))

  const db = {
    select,
    transaction: async (run: (tx: unknown) => Promise<unknown>) => run(db),
    update: mock((table: unknown) => ({
      set: mock((values: unknown) => ({
        where: mock(async () => {
          updateCalls.push({ table, values })
          return []
        }),
      })),
    })),
    delete: mock((_table: unknown) => ({
      where: mock(async () => {
        if (options?.failDelete) {
          throw new Error("delete failed")
        }
        return []
      }),
    })),
  }

  return { db: db as unknown as import("@ploydok/db").Db, updateCalls }
}

/** Never reach the agent of the machine that runs the tests. */
const serviceRemoveMock = mock(
  (_req: unknown, _meta: unknown, _opts: unknown, done: (err: Error | null, res: object) => void) =>
    done(null, {})
)
function sharedAgent(overrides: Record<string, unknown> = {}) {
  spyOn(singletonsMod, "getSharedAgent").mockReturnValue({
    listContainers: async () => ({ containers: [] }),
    imageRemove: async () => ({}),
    appPurge: async () => ({}),
    ...overrides,
  } as any)
}

describe("handleDeleteApp", () => {
  beforeEach(() => {
    mock.restore()
    serviceRemoveMock.mockClear()
    sharedAgent()
    spyOn(agentClientMod, "createAgentClient").mockReturnValue({
      serviceRemove: serviceRemoveMock, close() {},
    } as any)
  })

  it("stops a workspace cascade before deleting storage if the runtime cannot stop", async () => {
    const { removeAppRuntime } = await import("../../../src/worker/handlers/delete-app")
    const { db } = createMockDb()
    stopSwarmAppMock.mockRejectedValueOnce(new Error("Swarm unavailable"))
    const registry = spyOn(registryMod, "deleteRepository")
    const volumes = spyOn(appVolumesMod, "purgeAppVolumeRoot")
    await expect(removeAppRuntime(db, { appId: "test-strict-stop" }, true)).rejects.toThrow("Unable to stop")
    expect(registry).not.toHaveBeenCalled()
    expect(volumes).not.toHaveBeenCalled()
  })

  it("requires strict stops, and refuses a workspace cascade while task containers remain", async () => {
    const { removeAppRuntime } = await import("../../../src/worker/handlers/delete-app")
    const { db } = createMockDb()
    stopAppMock.mockClear()
    containersGoneMock
      .mockResolvedValueOnce({ gone: false, remaining: ["app-blue"] })
      .mockResolvedValueOnce({ gone: false, remaining: ["app-blue"] })
    const registry = spyOn(registryMod, "deleteRepository")
    const volumes = spyOn(appVolumesMod, "purgeAppVolumeRoot")
    await expect(removeAppRuntime(db, { appId: "draining" }, true)).rejects.toThrow("Unable to stop")
    expect(stopAppMock.mock.calls[0] as unknown[]).toEqual(["draining", db, { strict: true }])
    expect(registry).not.toHaveBeenCalled()
    expect(volumes).not.toHaveBeenCalled()
  })

  it("keeps the app, its files and its images when the workloads cannot be stopped", async () => {
    const { handleDeleteApp } = await import("../../../src/worker/handlers/delete-app")
    const { db, updateCalls } = createMockDb()
    stopSwarmAppMock.mockRejectedValueOnce(new Error("agent unreachable"))
    const registry = spyOn(registryMod, "deleteRepository")
    const volumes = spyOn(appVolumesMod, "purgeAppVolumeRoot")
    spyOn(queueClaimMod, "claimQueuedRow").mockResolvedValue({
      app_id: "app-stuck", requested_by_user_id: "user-1", source: "api", options: {},
    })
    await expect(
      handleDeleteApp(db, { id: "job", payload: { jobId: "job" } })
    ).rejects.toThrow("nothing was deleted: agent unreachable")
    expect(registry).not.toHaveBeenCalled()
    expect(volumes).not.toHaveBeenCalled()
    expect(db.delete).not.toHaveBeenCalled()
    expect(updateCalls.find((call) => call.table === app_delete_jobs)?.values).toMatchObject({
      status: "failed",
      error_message: expect.stringContaining("agent unreachable"),
    })
    // "deleting" hides the app and its delete button.
    expect(updateCalls.filter((call) => call.table === apps).at(-1)?.values).toMatchObject({ status: "failed" })
  })

  it("removes a service that an interrupted deployment never recorded", async () => {
    const { removeAppRuntime } = await import("../../../src/worker/handlers/delete-app")
    const { db } = createMockDb()
    containersGoneMock.mockResolvedValueOnce({
      gone: false, remaining: ["ploydok-app-shop-abc-web.1.k2x9", "ploydok-app-shop-abc-web.2.p0q1"],
    })
    await removeAppRuntime(db, { appId: "abc", deleteImages: false }, true)
    expect(serviceRemoveMock.mock.calls.map(([req]) => req)).toContainEqual({ serviceName: "ploydok-app-shop-abc-web" })
  })

  it.each([
    [null, true],
    ['503: This node is not a swarm manager. Use "docker swarm init" to connect it', true],
    ["500: context deadline exceeded", false],
  ])("removes the app's own service name when no container shows it (agent: %s)", async (failure, deleted) => {
    const { removeAppRuntime } = await import("../../../src/worker/handlers/delete-app")
    const { db } = createMockDb()
    if (failure) {
      serviceRemoveMock.mockImplementationOnce((_req, _meta, _opts, done) => done(new Error(failure), {}))
    }
    const volumes = spyOn(appVolumesMod, "purgeAppVolumeRoot").mockResolvedValue()
    const run = removeAppRuntime(db, { appId: "abc", deleteImages: false })
    await (deleted ? run : expect(run).rejects.toThrow("Unable to stop"))
    expect(serviceRemoveMock.mock.calls[0]?.[0]).toEqual({ serviceName: "ploydok-app-shop-abc" })
    expect(volumes).toHaveBeenCalledTimes(deleted ? 1 : 0)
  })

  it("erases nothing when a deployment starts while the workloads stop", async () => {
    const { removeAppRuntime } = await import("../../../src/worker/handlers/delete-app")
    const options: Parameters<typeof createMockDb>[0] = {}
    const { db, updateCalls } = createMockDb(options)
    const volumes = spyOn(appVolumesMod, "purgeAppVolumeRoot").mockResolvedValue()
    let claimedBeforeStop = false
    stopSwarmAppMock.mockImplementationOnce(async () => {
      claimedBeforeStop = updateCalls.some(
        (call) => (call.values as { status: string }).status === "deleting"
      )
      options.leaseReads = 1
    })
    await expect(
      removeAppRuntime(db, { appId: "abc", deleteImages: false })
    ).rejects.toThrow("still running")
    expect(claimedBeforeStop).toBe(true)
    expect(volumes).not.toHaveBeenCalled()
  })

  it("tears previews down before erasing anything, unrecorded containers included", async () => {
    const { handleDeleteApp } = await import("../../../src/worker/handlers/delete-app")
    const { db } = createMockDb({ previews: [7, 8] })
    const events: string[] = []
    sharedAgent({
      listContainers: async ({ kindFilter }: { kindFilter: string }) => ({
        containers: kindFilter === "preview"
          ? [{ id: "orphan", appId: "abc" }, { id: "other", appId: "another-app" }]
          : [],
      }),
      containerRemove: async ({ containerId }: { containerId: string }) => { events.push(`remove ${containerId}`) },
    })
    spyOn(previewTeardownMod, "handlePreviewTeardown").mockImplementation(async (_db, payload) => {
      events.push(`preview ${(payload as { prNumber: number }).prNumber}`)
    })
    spyOn(registryMod, "deleteRepository").mockImplementation(async (repo) => {
      events.push(`images ${repo}`)
      return { tagsDeleted: 0, errors: [] }
    })
    spyOn(queueClaimMod, "claimQueuedRow").mockResolvedValue({
      app_id: "abc", requested_by_user_id: "user-1", source: "api", options: {},
    })
    await handleDeleteApp(db, { id: "job", payload: { jobId: "job" } })
    expect(events).toEqual(["preview 7", "preview 8", "remove orphan", "images app-abc", "images preview-app-abc"])
  })

  it("deletes nothing when a preview cannot be torn down", async () => {
    const { handleDeleteApp } = await import("../../../src/worker/handlers/delete-app")
    const { db, updateCalls } = createMockDb({ previews: [7] })
    spyOn(previewTeardownMod, "handlePreviewTeardown").mockRejectedValue(new Error("caddy unreachable"))
    const registry = spyOn(registryMod, "deleteRepository")
    spyOn(queueClaimMod, "claimQueuedRow").mockResolvedValue({
      app_id: "abc", requested_by_user_id: "user-1", source: "api", options: {},
    })
    await expect(
      handleDeleteApp(db, { id: "job", payload: { jobId: "job" } })
    ).rejects.toThrow("caddy unreachable")
    expect(registry).not.toHaveBeenCalled()
    expect(db.delete).not.toHaveBeenCalled()
    expect(updateCalls.find((call) => call.table === app_delete_jobs)?.values).toMatchObject({ status: "failed" })
  })

  it("cancels a running deployment and waits for it before stopping the workloads", async () => {
    const { handleDeleteApp } = await import("../../../src/worker/handlers/delete-app")
    const { db, updateCalls } = createMockDb({ leaseReads: 1 })
    let cancelledFirst = false
    stopSwarmAppMock.mockImplementationOnce(async () => {
      cancelledFirst = updateCalls.some(
        (call) => call.table === builds && (call.values as { status: string }).status === "cancelled"
      )
    })
    spyOn(queueClaimMod, "claimQueuedRow").mockResolvedValue({
      app_id: "app-building", requested_by_user_id: "user-1", source: "api",
      options: { deleteImages: false, deleteBuildArtifacts: false },
    })
    const started = Date.now()
    await handleDeleteApp(db, { id: "job", payload: { jobId: "job" } })
    expect(cancelledFirst).toBe(true)
    expect(Date.now() - started).toBeGreaterThanOrEqual(900)
    expect(db.delete).toHaveBeenCalledWith(apps)
  })

  it("keeps the workloads and their files, and removes every route, when asked to skip Docker", async () => {
    const { handleDeleteApp } = await import("../../../src/worker/handlers/delete-app")
    const { db, updateCalls } = createMockDb({ previews: [7] })
    stopSwarmAppMock.mockClear()
    const routes = spyOn(routingMod, "removeAppRoutes").mockResolvedValue()
    const previewRoute = mock(async (_id: string) => {})
    spyOn(singletonsMod, "getSharedCaddy").mockReturnValue({ removeRoute: previewRoute } as any)
    const previews = spyOn(previewTeardownMod, "handlePreviewTeardown")
    const volumes = spyOn(appVolumesMod, "purgeAppVolumeRoot").mockResolvedValue()
    // A task that restarts pulls its image again.
    const images = spyOn(registryMod, "deleteRepository")
    images.mockClear()
    spyOn(queueClaimMod, "claimQueuedRow").mockResolvedValue({
      app_id: "kept", requested_by_user_id: "user-1", source: "api",
      options: { dockerCleanup: false, deleteBuildArtifacts: false },
    })
    const result = await handleDeleteApp(db, { id: "job", payload: { jobId: "job" } })
    expect(stopSwarmAppMock).not.toHaveBeenCalled()
    expect(previews).not.toHaveBeenCalled()
    expect(routes.mock.calls[0]?.[1]).toBe("kept")
    expect(previewRoute.mock.calls).toEqual([["preview-kept-kept-pr-7"]])
    expect(volumes).not.toHaveBeenCalled()
    expect(images).not.toHaveBeenCalled()
    expect(result?.steps).toMatchObject({
      registry: { kept: true }, localImages: { ok: true, kept: true },
      appVolumes: { ok: true, kept: true }, staticArtifacts: { ok: true, kept: true },
    })
    expect(updateCalls.at(-1)?.values).toMatchObject({
      status: "succeeded", error_message: expect.stringContaining("[appVolumes] kept"),
    })
  })

  it.each([true, false])("leaves volumes to the caller only in a workspace cascade (keepStorage: %s)", async (strict) => {
    const { removeAppRuntime, failedDeleteSteps } = await import("../../../src/worker/handlers/delete-app")
    const { db } = createMockDb()
    spyOn(registryMod, "deleteRepository").mockResolvedValue({ tagsDeleted: 0, errors: ["registry offline"] })
    const volumes = spyOn(appVolumesMod, "purgeAppVolumeRoot").mockResolvedValue()
    const result = await removeAppRuntime(db, { appId: "registry-down" }, strict)
    expect(failedDeleteSteps(result)).toEqual(["registry"])
    expect(volumes).toHaveBeenCalledTimes(strict ? 0 : 1)
  })

  it("wipes normal and preview repositories and local images before deleting the app and its build directory", async () => {
    const { handleDeleteApp } = await import("../../../src/worker/handlers/delete-app")
    const { db, updateCalls } = createMockDb()
    const root = await mkdtemp(path.join(tmpdir(), "ploydok-delete-"))
    const testEnv = env as { PLOYDOK_BUILD_DIR: string }
    const previous = env.PLOYDOK_BUILD_DIR
    testEnv.PLOYDOK_BUILD_DIR = root
    const appDir = path.join(root, "Demo_APP")
    const sibling = path.join(root, "other-app")
    await mkdir(appDir)
    await writeFile(path.join(appDir, "build.log"), "artifact")
    await mkdir(sibling)
    const remove = mock(async (_req: { image: string; allTags: boolean }) => ({
      deleted: true,
    }))
    spyOn(singletonsMod, "getSharedAgent").mockReturnValue({
      imageRemove: remove,
      listContainers: async () => ({ containers: [] }),
      appPurge: async () => ({}),
    } as any)
    const registry = spyOn(registryMod, "deleteRepository").mockResolvedValue({
      tagsDeleted: 2,
      errors: [],
    })
    spyOn(queueClaimMod, "claimQueuedRow").mockResolvedValue({
      app_id: "Demo_APP",
      requested_by_user_id: "user-1",
      source: "api",
      options: { dockerCleanup: true, deleteCaddyRoutes: false },
    })
    try {
      await handleDeleteApp(db, { id: "delete", payload: { jobId: "delete" } })
      expect(registry.mock.calls).toEqual([
        ["app-demo-app"],
        ["preview-app-demo-app"],
      ])
      const hosts = [
        ...new Set(
          [env.PLOYDOK_REGISTRY_URL, env.PLOYDOK_REGISTRY_PUSH_URL].map((url) =>
            url.replace(/^https?:\/\//, "")
          )
        ),
      ]
      expect(remove.mock.calls.map(([req]) => req)).toEqual(
        ["app-demo-app", "preview-app-demo-app"].flatMap((repo) =>
          hosts.map((host) => ({ image: `${host}/${repo}`, allTags: true }))
        )
      )
      expect(db.delete).toHaveBeenCalledWith(apps)
      await expect(access(appDir)).rejects.toThrow()
      await access(sibling)
      expect(updateCalls.at(-1)?.values).toMatchObject({ status: "succeeded" })
    } finally {
      testEnv.PLOYDOK_BUILD_DIR = previous
      await rm(root, { recursive: true, force: true })
    }
  })

  it("records partial image failures in the job while continuing repository cleanup and DB deletion", async () => {
    const { handleDeleteApp } = await import("../../../src/worker/handlers/delete-app")
    const { db, updateCalls } = createMockDb()
    const registry = spyOn(registryMod, "deleteRepository")
      .mockResolvedValueOnce({
        tagsDeleted: 1,
        errors: ["manifest DELETE 405"],
      })
      .mockResolvedValueOnce({ tagsDeleted: 1, errors: [] })
    const remove = mock(async () => {
      throw new Error("image in use")
    })
    spyOn(singletonsMod, "getSharedAgent").mockReturnValue({
      imageRemove: remove,
      listContainers: async () => ({ containers: [] }),
      appPurge: async () => ({}),
    } as any)
    spyOn(queueClaimMod, "claimQueuedRow").mockResolvedValue({
      app_id: "demo",
      requested_by_user_id: "user-1",
      source: "api",
      options: {
        dockerCleanup: true,
        deleteBuildArtifacts: false,
        deleteCaddyRoutes: false,
      },
    })
    await handleDeleteApp(db, { id: "delete", payload: { jobId: "delete" } })
    expect(registry).toHaveBeenCalledTimes(2)
    expect(remove.mock.calls.length).toBeGreaterThanOrEqual(2)
    expect(db.delete).toHaveBeenCalledWith(apps)
    const final = updateCalls.at(-1)?.values as {
      status: string
      error_message: string
    }
    expect(final.error_message).toContain("[localImages]")
    expect(final.error_message).toContain("image in use")
    // The app row is gone: leftover cleanup is a warning on a succeeded job.
    expect(final).toMatchObject({
      status: "succeeded",
      error_message: expect.stringContaining("[registry] manifest DELETE 405"),
    })
  })

  it("retries local image removal while a stopping container still uses the image", async () => {
    const { handleDeleteApp } = await import("../../../src/worker/handlers/delete-app")
    const { db, updateCalls } = createMockDb()
    spyOn(registryMod, "deleteRepository").mockResolvedValue({ tagsDeleted: 1, errors: [] })
    let attempts = 0
    const remove = mock(async () => {
      attempts++
      if (attempts <= 2) {
        throw new Error(
          "Docker responded with status code 409: conflict: unable to delete (must be forced) - container 670df2c1bbff is using its referenced image 813b39cd69d8"
        )
      }
    })
    spyOn(singletonsMod, "getSharedAgent").mockReturnValue({
      imageRemove: remove,
      listContainers: async () => ({ containers: [] }),
      appPurge: async () => ({}),
    } as any)
    spyOn(queueClaimMod, "claimQueuedRow").mockResolvedValue({
      app_id: "demo",
      requested_by_user_id: "user-1",
      source: "api",
      options: {
        dockerCleanup: true,
        deleteBuildArtifacts: false,
        deleteCaddyRoutes: false,
      },
    })
    const result = await handleDeleteApp(db, { id: "delete", payload: { jobId: "delete" } })
    expect(result?.steps.localImages).toEqual({ ok: true })
    expect(attempts).toBeGreaterThanOrEqual(3)
    expect(updateCalls.at(-1)?.values).toMatchObject({ status: "succeeded" })
  })

  it("preserves images when deleteImages is false", async () => {
    const { handleDeleteApp } = await import("../../../src/worker/handlers/delete-app")
    const { db } = createMockDb()
    const registry = spyOn(registryMod, "deleteRepository").mockResolvedValue({
      tagsDeleted: 0,
      errors: [],
    })
    const agent = spyOn(singletonsMod, "getSharedAgent")
    spyOn(queueClaimMod, "claimQueuedRow").mockResolvedValue({
      app_id: "demo",
      requested_by_user_id: "user-1",
      source: "api",
      options: {
        deleteImages: false,
        dockerCleanup: false,
        deleteBuildArtifacts: false,
        deleteCaddyRoutes: false,
      },
    })
    await handleDeleteApp(db, { id: "delete", payload: { jobId: "delete" } })
    expect(registry).not.toHaveBeenCalled()
    expect(agent).not.toHaveBeenCalled()
  })

  it("validates payload schema: throws on invalid JSON", async () => {
    const { handleDeleteApp } = await import("../../../src/worker/handlers/delete-app")
    const fakeDb = createMockDb().db
    const job = {
      id: "job-invalid",
      payload: "{invalid json}",
    }

    await expect(handleDeleteApp(fakeDb, job)).rejects.toThrow()
  })

  it("drops legacy payload with appId and audits unauthorized", async () => {
    const { handleDeleteApp } = await import("../../../src/worker/handlers/delete-app")
    const { db } = createMockDb()
    const auditSpy = spyOn(queueAuditMod, "auditUnauthorized")
    const claimSpy = spyOn(queueClaimMod, "claimQueuedRow")

    await handleDeleteApp(db, {
      id: "job-legacy",
      payload: JSON.stringify({ appId: "app-legacy" }),
    })

    expect(auditSpy).toHaveBeenCalledTimes(1)
    expect(auditSpy.mock.calls[0]?.[0]).toMatchObject({
      reason: "legacy payload format: drop after queue drain",
    })
    expect(claimSpy).not.toHaveBeenCalled()
  })

  it("claims jobId and marks app_delete_jobs as succeeded when cascade succeeds", async () => {
    const { handleDeleteApp } = await import("../../../src/worker/handlers/delete-app")
    const { db, updateCalls } = createMockDb()
    const claimed = {
      app_id: "app-1",
      requested_by_user_id: "user-1",
      source: "api",
      options: {
        deleteImages: false,
        dockerCleanup: false,
        deleteBuildArtifacts: false,
        deleteCaddyRoutes: false,
      },
    }

    spyOn(queueClaimMod, "claimQueuedRow").mockResolvedValue(claimed)

    await handleDeleteApp(db, {
      id: "job-success",
      payload: JSON.stringify({ jobId: "job-success" }),
    })

    expect(
      updateCalls.some(
        (call) =>
          call.table === app_delete_jobs &&
          (call.values as any).status === "succeeded"
      )
    ).toBeTrue()
    const appDeleteUpdate = updateCalls.find(
      (call) => call.table === app_delete_jobs
    )
    expect(appDeleteUpdate?.values).toMatchObject({ status: "succeeded" })
  })

  it("accepts BullMQ object payloads produced by enqueueWithDbRow", async () => {
    const { handleDeleteApp } = await import("../../../src/worker/handlers/delete-app")
    const { db, updateCalls } = createMockDb()
    const claimed = {
      app_id: "app-1",
      requested_by_user_id: "user-1",
      source: "api",
      options: {
        deleteImages: false,
        dockerCleanup: false,
        deleteBuildArtifacts: false,
        deleteCaddyRoutes: false,
      },
    }

    spyOn(queueClaimMod, "claimQueuedRow").mockResolvedValue(claimed)

    await handleDeleteApp(db, {
      id: "bullmq-job",
      payload: { jobId: "app-delete-row" },
    })

    expect(
      updateCalls.some(
        (call) =>
          call.table === app_delete_jobs &&
          (call.values as any).status === "succeeded"
      )
    ).toBeTrue()
  })

  it("removes the overlay and legacy bridge after deleting the last app", async () => {
    resetCaddyIdCache()
    const { handleDeleteApp } = await import("../../../src/worker/handlers/delete-app")
    const { db, updateCalls } = createMockDb({
      appProjectId: "ABC", projectNetworkName: "bridge", projectSwarmNetworkName: null,
    })
    const events: string[] = []
    spyOn(singletonsMod, "getSharedAgent").mockReturnValue({
      ingressStatus: async () => ({ overlayInventoryComplete: true, projectOverlays: [{ name: "ploydok-swarm-proj-abc", hasWorkloads: false }] }),
      listContainers: async () => ({ containers: [{ id: "caddy", name: "ploydok-caddy" }] }),
      appPurge: async () => ({}),
      inspectContainerHealth: async () => ({ running: true }),
      networkDisconnect: async ({ networkId }: any) => { events.push(`detach:${networkId}`) },
      networkRemove: async ({ networkId }: any) => { events.push(`remove:${networkId}`) },
    } as any)
    spyOn(queueClaimMod, "claimQueuedRow").mockResolvedValue({
      app_id: "app", requested_by_user_id: "user", source: "api",
      options: { deleteImages: false, dockerCleanup: true, deleteBuildArtifacts: false, deleteCaddyRoutes: false },
    })
    await handleDeleteApp(db, { id: "job", payload: { jobId: "job" } })
    expect(events).toEqual(["detach:ploydok-swarm-proj-abc", "remove:ploydok-swarm-proj-abc", "detach:bridge", "remove:bridge"])
    expect(updateCalls.filter(call => call.table === projects).map(call => call.values))
      .toEqual([{ swarm_network_name: null }, { network_name: null }])
    resetCaddyIdCache()
  })

  it.each(["database", "service", "app"])("keeps the project network when a %s still uses it", async (consumer) => {
    const { handleDeleteApp } = await import("../../../src/worker/handlers/delete-app")
    const { db, updateCalls } = createMockDb({
      appProjectId: "project-1",
      projectNetworkName: "ploydok-proj-project-1",
      databaseIds: consumer === "database" ? ["db-1"] : [],
      serviceIds: consumer === "service" ? ["svc-1"] : [],
      remainingAppIds: consumer === "app" ? ["app-2"] : [],
    })
    const claimed = {
      app_id: "app-1",
      requested_by_user_id: "user-1",
      source: "api",
      options: {
        deleteImages: false,
        dockerCleanup: false,
        deleteBuildArtifacts: false,
        deleteCaddyRoutes: false,
      },
    }

    spyOn(queueClaimMod, "claimQueuedRow").mockResolvedValue(claimed)

    await handleDeleteApp(db, {
      id: "job-network-skip",
      payload: { jobId: "app-delete-row" },
    })

    expect(updateCalls.some((call) => call.table === projects)).toBeFalse()
    expect(
      updateCalls.some(
        (call) =>
          call.table === app_delete_jobs &&
          (call.values as any).status === "succeeded"
      )
    ).toBeTrue()
  })

  it("asks the agent to erase the Ploydok and Compose volumes of the app", async () => {
    const { handleDeleteApp } = await import("../../../src/worker/handlers/delete-app")
    const { db, updateCalls } = createMockDb()
    const claimed = {
      app_id: "app-with-volumes",
      requested_by_user_id: "user-1",
      source: "api",
      options: {
        deleteImages: false,
        dockerCleanup: true,
        deleteBuildArtifacts: false,
        deleteCaddyRoutes: false,
      },
    }

    const appPurge = mock(async (_req: unknown) => ({}))
    sharedAgent({ appPurge })
    spyOn(queueClaimMod, "claimQueuedRow").mockResolvedValue(claimed)

    await handleDeleteApp(db, {
      id: "job-volume-purge",
      payload: { jobId: "app-delete-row" },
    })

    expect(appPurge.mock.calls).toEqual([[{
      appId: "app-with-volumes", volumeId: "", composeDirectory: "tmp-shop-app-with-volumes",
    }]])
    expect(
      updateCalls.some(
        (call) =>
          call.table === app_delete_jobs &&
          (call.values as any).status === "succeeded"
      )
    ).toBeTrue()
  })

  it("marks app_delete_jobs as failed when cascade step throws unexpectedly", async () => {
    const { handleDeleteApp } = await import("../../../src/worker/handlers/delete-app")
    const { db, updateCalls } = createMockDb({ failDelete: true })
    const claimed = {
      app_id: "app-1",
      requested_by_user_id: "user-1",
      source: "api",
      options: {
        deleteImages: false,
        dockerCleanup: false,
        deleteBuildArtifacts: false,
        deleteCaddyRoutes: false,
      },
    }

    spyOn(queueClaimMod, "claimQueuedRow").mockResolvedValue(claimed)

    await handleDeleteApp(db, {
      id: "job-fail",
      payload: JSON.stringify({ jobId: "job-fail" }),
    })

    expect(
      updateCalls.some(
        (call) =>
          call.table === app_delete_jobs &&
          (call.values as any).status === "failed"
      )
    ).toBeTrue()
    const appDeleteUpdate = updateCalls.find(
      (call) => call.table === app_delete_jobs
    )
    expect(appDeleteUpdate?.values).toMatchObject({
      status: "failed",
      error_message: expect.stringContaining("delete failed"),
    })
  })

  it.each([
    [new Error("purge failed"), "[appVolumes] purge failed"],
    [Object.assign(new Error("12 UNIMPLEMENTED"), { code: 12, details: "" }), "agent is too old to erase volumes"],
  ])("keeps the app when its volumes could not be erased (%s)", async (failure, message) => {
    const { handleDeleteApp } = await import("../../../src/worker/handlers/delete-app")
    const { db, updateCalls } = createMockDb()
    const claimed = {
      app_id: "app-volume-fail",
      requested_by_user_id: "user-1",
      source: "api",
      options: {
        deleteImages: false,
        dockerCleanup: true,
        deleteBuildArtifacts: false,
        deleteCaddyRoutes: false,
      },
    }

    spyOn(queueClaimMod, "claimQueuedRow").mockResolvedValue(claimed)
    sharedAgent({ appPurge: async () => { throw failure } })

    const result = await handleDeleteApp(db, {
      id: "job-volume-fail",
      payload: JSON.stringify({ jobId: "job-volume-fail" }),
    })

    const finalUpdate = updateCalls.find(
      (call) =>
        call.table === app_delete_jobs && "status" in (call.values as any)
    )
    expect((finalUpdate?.values as any).status).toBe("failed")
    expect((finalUpdate?.values as any).error_message).toContain(message)
    expect(result?.steps.dbCascade.ok).toBe(false)
    expect(db.delete).not.toHaveBeenCalled()
    expect(updateCalls.filter((call) => call.table === apps).at(-1)?.values).toMatchObject({ status: "failed" })
  })

  it("stops the Swarm service before leftover docker containers", async () => {
    stopSwarmAppMock.mockClear()
    stopAppMock.mockClear()
    const { handleDeleteApp } = await import("../../../src/worker/handlers/delete-app")
    const { db } = createMockDb()
    const claimed = {
      app_id: "app-swarm",
      requested_by_user_id: "user-1",
      source: "api",
      options: {
        deleteImages: false,
        dockerCleanup: true,
        deleteBuildArtifacts: false,
        deleteCaddyRoutes: false,
      },
    }

    spyOn(queueClaimMod, "claimQueuedRow").mockResolvedValue(claimed)

    await handleDeleteApp(db, {
      id: "job-swarm-cleanup",
      payload: { jobId: "app-delete-row" },
    })

    expect(stopSwarmAppMock).toHaveBeenCalledTimes(1)
    expect(stopAppMock).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(stopSwarmAppMock.mock.calls)).toContain("app-swarm")
  })
})
