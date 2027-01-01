// SPDX-License-Identifier: AGPL-3.0-only
import type { Db } from "@ploydok/db"
import { afterEach, describe, expect, it, mock, spyOn } from "bun:test"
import { mkdtemp, mkdir, rm, stat, utimes, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import {
  buildCacheRetention,
  cleanupBuildCaches,
  pruneBuildKitCache,
  stopCleanupBuildCachesCron,
} from "../../../src/worker/jobs/cleanup-build-caches"
import * as singletons from "../../../src/debug/singletons"

const roots: string[] = []

async function makeRoot(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "ploydok-cache-test-"))
  roots.push(root)
  return root
}

async function touchDir(dir: string, date: Date): Promise<void> {
  await utimes(dir, date, date)
}

describe("cleanupBuildCaches", () => {
  afterEach(async () => {
    stopCleanupBuildCachesCron()
    await Promise.all(
      roots.splice(0).map((root) =>
        rm(root, {
          recursive: true,
          force: true,
        })
      )
    )
  })

  it("removes stale app build cache directories", async () => {
    const root = await makeRoot()
    const cacheDir = path.join(root, "app-1", ".nixpacks-cache")
    await mkdir(cacheDir, { recursive: true })
    await writeFile(path.join(cacheDir, "layer"), "cached")
    await touchDir(cacheDir, new Date("2026-04-20T08:00:00.000Z"))

    const result = await cleanupBuildCaches({
      rootDir: root,
      now: new Date("2026-05-10T08:00:00.000Z"),
    })

    expect(result.appsScanned).toBe(1)
    expect(result.cacheDirsScanned).toBe(1)
    expect(result.removedDirs).toBe(1)
    expect(result.removedBytes).toBe(6)
    await expect(stat(cacheDir)).rejects.toThrow()
  })

  it("keeps recent app build cache directories", async () => {
    const root = await makeRoot()
    const cacheDir = path.join(root, "app-1", ".buildkit-cache")
    await mkdir(cacheDir, { recursive: true })
    await writeFile(path.join(cacheDir, "layer"), "cached")
    await touchDir(cacheDir, new Date("2026-05-09T08:00:00.000Z"))

    const result = await cleanupBuildCaches({
      rootDir: root,
      now: new Date("2026-05-10T08:00:00.000Z"),
    })

    expect(result.removedDirs).toBe(0)
    expect((await stat(cacheDir)).isDirectory()).toBe(true)
  })

  it("never removes a stale cache owned by an active build", async () => {
    const root = await makeRoot()
    const cacheDir = path.join(root, "app-active", ".buildkit-cache")
    await mkdir(cacheDir, { recursive: true })
    await writeFile(path.join(cacheDir, "layer"), "cached")
    await touchDir(cacheDir, new Date("2026-04-20T08:00:00.000Z"))

    const result = await cleanupBuildCaches({
      rootDir: root,
      now: new Date("2026-05-10T08:00:00.000Z"),
      activeAppIds: new Set(["app-active"]),
    })

    expect(result.removedDirs).toBe(0)
    expect(result.skippedActiveApps).toBe(1)
    expect((await stat(cacheDir)).isDirectory()).toBe(true)
  })

  it.each([
    // 5% of the 40 GB disk below.
    ["default", "2000"],
    ["5g", "5000"],
    ["64M", "64"],
    ["512k", "0.512"],
  ] as const)("passes %s to buildctl as decimal MB", async (keepStorage, mb) => {
    const agent = spyOn(singletons, "getSharedAgent").mockReturnValue({
      hostStats: async () => ({ diskUsedBytes: 1e9, diskTotalBytes: 40e9, error: "" }),
    } as unknown as ReturnType<typeof singletons.getSharedAgent>)
    const spawn = mock(() => ({
      stdout: new Response("ID RECLAIMABLE SIZE\ncache-1 true 42B\n").body!,
      stderr: new Response("").body!,
      exited: Promise.resolve(0),
    }))

    const result = await pruneBuildKitCache({
      keepDuration: "24h",
      ...(keepStorage === "default" ? {} : { keepStorage }),
      address: "tcp://buildkitd:1234",
      spawn,
    })

    expect(result.ok).toBe(true)
    expect(spawn).toHaveBeenCalledWith(
      [
        "buildctl",
        "--addr",
        "tcp://buildkitd:1234",
        "prune",
        "--keep-duration",
        "24h",
        "--keep-storage",
        mb,
      ],
      { stdout: "pipe", stderr: "pipe" }
    )
    agent.mockRestore()
  })

  it("prunes a Docker buildx builder when the address names one", async () => {
    const spawn = mock(() => ({
      stdout: new Response("Total: 42B\n").body!,
      stderr: new Response("").body!,
      exited: Promise.resolve(0),
    }))

    const result = await pruneBuildKitCache({
      keepDuration: "24h",
      keepStorage: "5g",
      address: "buildx://ploydok-dev",
      spawn,
    })

    expect(result.ok).toBe(true)
    expect(spawn).toHaveBeenCalledWith(
      [
        "docker",
        "buildx",
        "prune",
        "--builder",
        "ploydok-dev",
        "--force",
        "--filter",
        "until=24h",
        "--reserved-space",
        "5GB",
      ],
      { stdout: "pipe", stderr: "pipe" }
    )
  })

  it("empties the cache only when no app is left", async () => {
    const dbWith = (rows: { id: string }[]) =>
      ({
        select: () => ({ from: () => ({ limit: async () => rows }) }),
      }) as unknown as Db
    expect(await buildCacheRetention(dbWith([{ id: "app" }]))).toEqual({})

    const spawn = mock(() => ({
      stdout: new Response("Total: 42B\n").body!,
      stderr: new Response("").body!,
      exited: Promise.resolve(0),
    }))
    await pruneBuildKitCache({
      ...(await buildCacheRetention(dbWith([]))),
      address: "tcp://buildkitd:1234",
      spawn,
    })
    expect(spawn).toHaveBeenCalledWith(
      [
        "buildctl",
        "--addr",
        "tcp://buildkitd:1234",
        "prune",
        "--keep-duration",
        "0h",
        "--keep-storage",
        "0",
      ],
      { stdout: "pipe", stderr: "pipe" }
    )
  })

  it("does not report success when dedicated BuildKit prune fails", async () => {
    const spawn = mock(() => ({
      stdout: new Response("").body!,
      stderr: new Response("failed to dial buildkitd").body!,
      exited: Promise.resolve(1),
    }))

    const result = await pruneBuildKitCache({
      keepStorage: "2g",
      address: "tcp://buildkitd:1234",
      spawn,
    })

    expect(result).toEqual({
      ok: false,
      exitCode: 1,
      output: "failed to dial buildkitd",
      error: "failed to dial buildkitd",
    })
  })
})
