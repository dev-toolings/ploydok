// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, mock } from "bun:test"

const dockerCleanup = mock(async () => ({}))
const dockerCleanupSelected = mock(async () => ({
  cleaned: { stoppedContainersDeleted: 1 },
  skipped: [{ kind: "images", id: "i1", reason: "in use" }],
}))
mock.module("../../../src/debug/singletons", () => ({
  getSharedAgent: () => ({ dockerCleanup, dockerCleanupSelected }),
  getSharedCaddy: () => ({}),
}))

const { DOCKER_CLEANUP_GATE_HEARTBEAT_MS, DOCKER_CLEANUP_GATE_TTL_MS, cleanDocker, cleanupSummary, persistDockerCleanupProgress } =
  await import("../../../src/worker/handlers/gc-docker")

describe("Docker cleanup selection", () => {
  it("removes only the selected resources and reports the skipped ones", async () => {
    const result = await cleanDocker({ containers: ["c1"], images: ["i1"], networks: [], caches: ["local"] })
    expect(dockerCleanupSelected).toHaveBeenCalledWith({
      containerIds: ["c1"], imageIds: ["i1"], networkIds: [], buildCache: false,
    })
    expect(dockerCleanup).not.toHaveBeenCalled()
    expect(result).toMatchObject({ stoppedContainersDeleted: 1, skippedCount: 1 })
  })

  it("leaves Docker alone when only Ploydok caches are selected", async () => {
    dockerCleanupSelected.mockClear()
    const result = await cleanDocker({ containers: [], images: [], networks: [], caches: ["buildkit"] })
    expect(result).toEqual({ status: "not_selected" })
    expect(dockerCleanupSelected).not.toHaveBeenCalled()
    expect(dockerCleanup).not.toHaveBeenCalled()
  })

  it("keeps the full cleanup when there is no selection", async () => {
    await cleanDocker(undefined)
    expect(dockerCleanup).toHaveBeenCalledTimes(1)
  })
})

describe("Docker cleanup summary", () => {
  it("adds what each stage freed and stays silent when nothing was removed", () => {
    expect(
      cleanupSummary({
        docker: {
          stoppedContainersDeleted: 2, unusedImagesDeleted: 3,
          imagesSpaceReclaimedBytes: 100, builderCacheSpaceReclaimedBytes: 10,
        },
        localCaches: { removedBytes: 5 },
        registry: { status: "succeeded", freedBytes: 1000 },
      })
    ).toEqual({ containers: 2, images: 3, freedBytes: 1115 })
    expect(
      cleanupSummary({ docker: { status: "skipped_active_builds" }, localCaches: { status: "pending" } })
    ).toBeNull()
  })
})

describe("Docker cleanup distributed lock", () => {
  it("renews the writer gate with at least two retry windows before expiry", () => {
    expect(DOCKER_CLEANUP_GATE_HEARTBEAT_MS).toBeLessThan(DOCKER_CLEANUP_GATE_TTL_MS / 2)
  })
})

describe("Docker cleanup progressive persistence", () => {
  it("writes completed stages before a later stage can fail", async () => {
    const set = mock(() => ({ where: mock(() => Promise.resolve()) }))
    const db = { update: mock(() => ({ set })) } as any
    const result = { docker: { status: "succeeded" }, localCaches: { status: "pending" } }
    await persistDockerCleanupProgress(db, "job-1", result)
    expect(db.update).toHaveBeenCalledTimes(1)
    expect(set).toHaveBeenCalledWith({ result })
  })
})
