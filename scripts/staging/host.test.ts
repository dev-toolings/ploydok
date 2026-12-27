// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true })
})

function host() {
  const dir = mkdtempSync(join(tmpdir(), "release-host-"))
  dirs.push(dir)
  const stub = (name: string, script: string) =>
    writeFileSync(join(dir, name), `#!/bin/sh\nset -eu\n${script}\n`, {
      mode: 0o700,
    })
  const run = (script: string, ...args: string[]) =>
    Bun.spawnSync(["bash", join(import.meta.dir, script), ...args], {
      env: {
        HOME: dir,
        PATH: `${dir}:${process.env.PATH}`,
      },
    })
  return { stub, run }
}

test("the local release measures disk on macOS and cleans up a failed build", () => {
  const { stub, run } = host()
  stub("df", 'test "$1" = -kP && echo disk')
  stub(
    "docker",
    `case "$*" in
      "buildx build "*) exit 42 ;;
      "buildx rm "*) echo cleaned ;;
    esac`
  )
  const result = run(
    "../release-local/release.sh",
    "--version",
    "0.1.0-rc.local",
    "--platform",
    "linux/amd64"
  )
  expect(result.exitCode).toBe(42)
  expect(result.stdout.toString().match(/^disk$/gm)).toHaveLength(2)
  expect(result.stdout.toString()).toContain("cleaned")
})
