// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, describe, expect, test, beforeEach } from "bun:test"
import {
  chmod,
  mkdir,
  mkdtemp,
  rm,
  readFile,
  readlink,
  readdir,
  utimes,
  writeFile,
} from "node:fs/promises"
import path from "node:path"
import { tmpdir } from "node:os"
import { existsSync } from "node:fs"
import {
  currentStaticRelease,
  gcOldShas,
  promoteStaticRelease,
  runStaticBuild,
} from "../../../src/worker/handlers/build-static"

let workspaceRoot: string

beforeEach(async () => {
  workspaceRoot = await mkdtemp(path.join(tmpdir(), "ploydok-static-test-"))
  Bun.env["PLOYDOK_STATIC_ROOT"] = workspaceRoot
})

afterEach(async () => {
  delete Bun.env["PLOYDOK_STATIC_ROOT"]
  await rm(workspaceRoot, { recursive: true, force: true })
})

async function createStaticProject(): Promise<string> {
  const projectDir = await mkdtemp(path.join(tmpdir(), "ploydok-static-src-"))
  const builderDir = path.join(projectDir, "vendor", "static-builder")
  await mkdir(builderDir, { recursive: true })
  await writeFile(
    path.join(builderDir, "package.json"),
    JSON.stringify({
      name: "static-builder",
      version: "1.0.0",
      bin: { "static-builder": "bin.js" },
    })
  )
  await writeFile(
    path.join(builderDir, "bin.js"),
    `#!/usr/bin/env bun
import { mkdirSync, writeFileSync } from "node:fs"
mkdirSync("dist/assets", { recursive: true })
writeFileSync("dist/index.html", '<!doctype html><div id="app">static-ok</div>')
writeFileSync("dist/assets/app.css", "body{color:#123456}")
`
  )
  await chmod(path.join(builderDir, "bin.js"), 0o755)
  await writeFile(
    path.join(projectDir, "package.json"),
    JSON.stringify({
      scripts: { build: "static-builder" },
      dependencies: { "static-builder": "file:./vendor/static-builder" },
    })
  )
  return projectDir
}

/** Publishes a site that needs no build step. */
async function publish(sha: string, beforePublish?: () => Promise<void>) {
  const sourceDir = await mkdtemp(path.join(tmpdir(), "ploydok-static-src-"))
  await mkdir(path.join(sourceDir, "dist"))
  await writeFile(path.join(sourceDir, "dist", "index.html"), sha)
  return runStaticBuild({
    appId: "app1",
    sha,
    sourceDir,
    ...(beforePublish ? { beforePublish } : {}),
  })
}

describe("build-static", () => {
  test("runStaticBuild construit un vrai projet static et publie current", async () => {
    const projectDir = await createStaticProject()
    const logs: string[] = []
    const r = await runStaticBuild({
      appId: "app1",
      sha: "abc123",
      sourceDir: projectDir,
      onLog: (line) => logs.push(line),
    })
    expect(logs[0]).toContain(" install --no-save")
    expect(
      logs.findIndex((line) => line.includes(" install --no-save"))
    ).toBeLessThan(logs.findIndex((line) => line.includes(" run build")))
    expect(existsSync(r.shaDir)).toBe(true)
    expect(await readFile(path.join(r.shaDir, "index.html"), "utf8")).toContain(
      "static-ok"
    )
    const link = await readlink(r.currentSymlink)
    expect(link).toBe("abc123")
    await rm(projectDir, { recursive: true, force: true })
  })

  test("promoteStaticRelease repointe atomiquement vers un nouveau SHA", async () => {
    await runStaticBuild({
      appId: "app1",
      sha: "v1",
      sourceDir: await createStaticProject(),
    })
    // simule un 2e build
    const v2dir = path.join(workspaceRoot, "app1", "v2")
    await mkdir(v2dir, { recursive: true })
    await promoteStaticRelease("app1", "v2")

    const link = await readlink(path.join(workspaceRoot, "app1", "current"))
    expect(link).toBe("v2")
  })

  test("une racine non inscriptible remonte un message actionnable", async () => {
    await chmod(workspaceRoot, 0o555)
    try {
      await expect(
        runStaticBuild({
          appId: "app1",
          sha: "abc123",
          sourceDir: await createStaticProject(),
        })
      ).rejects.toThrow(/PLOYDOK_STATIC_ROOT/)
    } finally {
      await chmod(workspaceRoot, 0o755)
    }
  })

  test("a release that is gone is refused and the current one stays online", async () => {
    await publish("v1")
    await expect(promoteStaticRelease("app1", "missing")).rejects.toThrow(
      "Static release missing is no longer on disk"
    )
    expect(await currentStaticRelease("app1")).toBe("v1")
    expect(await currentStaticRelease("never-deployed")).toBeNull()
  })

  test("rebuilding the live release never touches its files, even when cancelled", async () => {
    const live = await publish("v1")
    await writeFile(path.join(live.shaDir, "marker"), "live")
    await expect(
      publish("v1", async () => {
        expect(existsSync(path.join(live.shaDir, "marker"))).toBe(true)
        throw new Error("cancelled")
      })
    ).rejects.toThrow("cancelled")
    expect(await currentStaticRelease("app1")).toBe("v1")
    expect(existsSync(path.join(live.shaDir, "marker"))).toBe(true)

    const next = await publish("v1")
    expect(next.sha).toMatch(/^v1-.+/)
    expect(await currentStaticRelease("app1")).toBe(next.sha)
  })

  test("gcOldShas keeps the most recent releases, whatever their names", async () => {
    const day = 86_400
    for (const [name, age] of [["aaa", 1], ["zzz", 3], ["mmm", 2], ["old-live", 9], [".tmp-crash", 0]] as const) {
      const dir = path.join(workspaceRoot, "app1", name)
      await mkdir(dir, { recursive: true })
      const at = Date.now() / 1000 - age * day
      await utimes(dir, at, at)
    }
    await promoteStaticRelease("app1", "old-live")
    await gcOldShas("app1", 2)
    const left = await readdir(path.join(workspaceRoot, "app1"))
    expect(left.sort()).toEqual(["aaa", "current", "mmm", "old-live"])
  })

  test("une annulation avant publication conserve la génération active", async () => {
    await runStaticBuild({
      appId: "app1",
      sha: "v1",
      sourceDir: await createStaticProject(),
    })
    await expect(
      runStaticBuild({
        appId: "app1",
        sha: "v2",
        sourceDir: await createStaticProject(),
        beforePublish: async () => {
          throw new Error("cancelled")
        },
      })
    ).rejects.toThrow("cancelled")
    expect(await readlink(path.join(workspaceRoot, "app1", "current"))).toBe(
      "v1"
    )
    expect(existsSync(path.join(workspaceRoot, "app1", "v2"))).toBe(false)
  })

  test("gcOldShas garde keepN + préserve current", async () => {
    // Crée 5 builds successifs : v1, v2, v3, v4, v5 — current = v5
    for (const v of ["v1", "v2", "v3", "v4", "v5"]) {
      await runStaticBuild({
        appId: "app1",
        sha: v,
        sourceDir: await createStaticProject(),
      })
    }
    const deleted = await gcOldShas("app1", 3)
    // Plus récents d'abord : [v5, v4, v3, v2, v1] → garde 3 premiers, target = [v2, v1]
    // v5 = current → exclu de delete dans tous les cas
    expect(deleted).toBe(2)
    const remaining = (
      await readdir(path.join(workspaceRoot, "app1"), { withFileTypes: true })
    )
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort()
    expect(remaining).toContain("v3")
    expect(remaining).toContain("v4")
    expect(remaining).toContain("v5") // current preserved
    expect(remaining).not.toContain("v1")
    expect(remaining).not.toContain("v2")
  })
})
