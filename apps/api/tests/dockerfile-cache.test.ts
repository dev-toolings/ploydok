// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "bun:test"
import { existsSync, readdirSync, readFileSync } from "node:fs"

const repoRoot = new URL("../../../", import.meta.url)
const dockerfiles = {
  api: "apps/api/Dockerfile",
  web: "apps/web/Dockerfile",
  agent: "agent/Dockerfile.prod",
}

function stage(app: keyof typeof dockerfiles, name: string): string {
  const path = dockerfiles[app]
  const found = readFileSync(new URL(path, repoRoot), "utf8")
    .split(/^(?=FROM )/m)
    .find((part) => part.split("\n", 1)[0]?.endsWith(` AS ${name}`))
  if (!found) throw new Error(`stage ${name} not found in ${path}`)
  return found
}

describe("image layer cache", () => {
  it("installs the API dependencies from the workspace manifests only", () => {
    const copied = [
      ...stage("api", "dependencies").matchAll(/^COPY (.+)$/gm),
    ].flatMap((match) =>
      match[1]!
        .split(/\s+/)
        .filter((arg) => !arg.startsWith("--"))
        .slice(0, -1)
    )
    const packages = readdirSync(new URL("packages/", repoRoot))
      .map((name) => `packages/${name}/package.json`)
      .filter((path) => existsSync(new URL(path, repoRoot)))

    expect(copied.sort()).toEqual(
      [
        "package.json",
        "bun.lock",
        "apps/api/package.json",
        "apps/web/package.json",
        ...packages,
      ].sort()
    )
  })

  it("keeps the commit version out of the API dependency stage", () => {
    expect(stage("api", "dependencies")).not.toContain("PLOYDOK_BUILD_VERSION")
  })

  it("leaves declarations, source maps and tests out of the API image", () => {
    const install = stage("api", "dependencies")
    for (const pattern of ["*.d.ts", "*.d.cts", "*.d.mts", "*.map"]) {
      expect(install).toContain(`-name '${pattern}'`)
    }
    expect(install).toMatch(/find \/app\/node_modules [^&]*-delete/)
    expect(stage("api", "sources")).toContain(
      "find apps packages -type f -name '*.test.ts' -delete"
    )
    expect(stage("api", "sources")).toContain("rm -rf apps/api/tests")
  })

  it.each(["api", "web", "agent"] as const)(
    "upgrades the %s system packages once a day, not on every commit",
    (app) => {
      const runtime = stage(app, "runtime")
      const upgrade = runtime.indexOf("apt-get upgrade")
      const refresh = runtime.indexOf("ARG PLOYDOK_APT_REFRESH")

      expect(refresh).toBeGreaterThan(-1)
      expect(upgrade).toBeGreaterThan(refresh)
      // An ARG above the upgrade is part of its cache key.
      expect(runtime.slice(0, upgrade)).not.toContain("PLOYDOK_BUILD_VERSION")
      if (app !== "agent") {
        expect(runtime.slice(upgrade)).toMatch(/^ARG PLOYDOK_BUILD_VERSION/m)
      }
    }
  )

  it("receives the daily key from the image workflow", () => {
    const workflow = Bun.YAML.parse(
      readFileSync(
        new URL(".github/workflows/release-images.yml", repoRoot),
        "utf8"
      )
    ) as {
      jobs: {
        build: {
          steps: Array<{
            id?: string
            run?: string
            with?: Record<string, unknown>
          }>
        }
      }
    }
    const steps = workflow.jobs.build.steps
    const key = steps.findIndex((step) => step.id === "apt")
    const build = steps.findIndex((step) => step.id === "build")

    expect(steps[key]?.run).toBe(
      'echo "refresh=$(date -u +%F)" >> "$GITHUB_OUTPUT"'
    )
    expect(build).toBeGreaterThan(key)
    expect(String(steps[build]?.with?.["build-args"]).split("\n")).toContain(
      "PLOYDOK_APT_REFRESH=${{ steps.apt.outputs.refresh }}"
    )
  })
})
