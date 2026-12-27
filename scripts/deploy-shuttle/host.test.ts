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
  const dir = mkdtempSync(join(tmpdir(), "shuttle-host-"))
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
        PLOYDOK_SHUTTLE_SCAN_REPORTS: dir,
        PLOYDOK_SHUTTLE_SCAN_CACHE: dir,
        SHUTTLE_BIN: join(dir, "shuttle"),
      },
    })
  return { stub, run }
}

test("Shuttle retains the current release and the previous Swarm images", async () => {
  const config = await Bun.file(join(import.meta.dir, "../../deploy/shuttle-staging.json")).json()
  expect(config.retention?.keep_releases).toBe(2)
})

test("the deployment wrapper measures disk and cache with BSD-compatible flags", () => {
  const { stub, run } = host()
  stub("shuttle", "exit 0")
  stub("docker", 'test "$1" = update')
  stub("bun", "exit 0")
  stub("df", 'test "$1" = -kP && echo disk')
  stub("du", 'test "$1" = -sk && printf "42\\tcache\\n"')
  const result = run("../deploy-shuttle.sh")
  expect(result.exitCode).toBe(0)
  expect(result.stdout.toString().match(/disk/g)).toHaveLength(2)
})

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

test("image verification uses the socket group inside the Docker engine", () => {
  const { stub, run } = host()
  stub("stat", "exit 1")
  stub(
    "docker",
    `case "$*" in
      *"--entrypoint stat"*) echo 763 ;;
      *"--group-add 763 "*"--exit-code 1 --ignore-unfixed --severity CRITICAL"*) exit 0 ;;
      *) exit 1 ;;
    esac`
  )
  const result = run("verify-image.sh", "127.0.0.1:5000/ploydok-api:fixture")
  expect(result.exitCode).toBe(0)
})
