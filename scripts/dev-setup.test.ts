// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, expect, test } from "bun:test"
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseEnvFile } from "./check-stack"

const makefile = join(import.meta.dir, "../Makefile")
const folders: string[] = []

afterEach(() => {
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true })
})

function fixture(os: "Darwin" | "Linux", initial = "") {
  const cwd = mkdtempSync(join(tmpdir(), "ploydok-setup-"))
  folders.push(cwd)
  mkdirSync(join(cwd, "apps/api"), { recursive: true })
  symlinkSync(makefile, join(cwd, "Makefile"))
  symlinkSync(import.meta.dir, join(cwd, "scripts"))
  const file = join(cwd, "apps/api/.env.local")
  if (initial) writeFileSync(file, initial)
  const make = (...args: string[]) =>
    Bun.spawnSync(["make", `HOST_OS=${os}`, ...args], {
      cwd,
      env: {
        HOME: cwd,
        PATH: `${cwd}:${process.env.PATH}`,
        DOCKER_HOST: `unix://${cwd}/no-daemon.sock`,
      },
    })
  const run = (...args: string[]) => {
    const result = make(...args)
    expect(result.exitCode).toBe(0)
    return result.stdout.toString()
  }
  const init = () => {
    run("secrets-init")
    return readFileSync(file, "utf8")
  }
  return { cwd, file, run, init, make }
}

test("Mac setup uses the authenticated loopback agent and preserves existing values", () => {
  const { cwd, file, run, init } = fixture("Darwin")
  const first = init()
  const config = parseEnvFile(first)
  const pki = join(cwd, ".ploydok-dev/agent-pki")
  expect(config.get("PLOYDOK_AGENT_ADDR")).toBe("127.0.0.1:50051")
  expect(config.get("PLOYDOK_AGENT_REQUIRE_MTLS")).toBe("1")
  expect(config.get("PLOYDOK_AGENT_CA")).toBe(join(pki, "ca.pem"))
  expect(config.get("PLOYDOK_AGENT_CLIENT_CERT")).toBe(join(pki, "client.pem"))
  expect(config.get("PLOYDOK_AGENT_CLIENT_KEY")).toBe(join(pki, "client.key"))
  expect(statSync(pki).mode & 0o077).toBe(0)
  expect(statSync(file).mode & 0o077).toBe(0)
  expect(init() === first).toBe(true)
  expect(run("-n", "infra-up")).toContain("-f infra/docker-compose.macos.yml")
})

test("Linux keeps the local socket and base Compose file", () => {
  const { init, run } = fixture("Linux")
  expect(parseEnvFile(init()).has("PLOYDOK_AGENT_ADDR")).toBe(false)
  expect(run("-n", "infra-up")).not.toContain("docker-compose.macos.yml")
})

test("an explicitly configured agent keeps its own transport", () => {
  const { init } = fixture("Darwin", "PLOYDOK_AGENT_SOCKET=/tmp/custom.sock\n")
  const config = parseEnvFile(init())
  expect(config.get("PLOYDOK_AGENT_SOCKET")).toBe("/tmp/custom.sock")
  expect(config.has("PLOYDOK_AGENT_ADDR")).toBe(false)
  expect(config.has("PLOYDOK_AGENT_CA")).toBe(false)
})

test("only install starts servers after the setup checks", () => {
  const { run } = fixture("Darwin")
  const setup = run("-n", "setup")
  expect(setup).toContain("--infra-only")
  expect(setup).not.toContain("turbo dev")
  const install = run("-n", "install")
  expect(install).toMatch(/db-migrate[\s\S]+--infra-only[\s\S]+turbo dev/)
  expect(install.match(/ up -d$/gm)).toHaveLength(1)
})

test("a builder that runs outside Compose is replaced once", () => {
  const { cwd, run, make } = fixture("Linux")
  writeFileSync(
    join(cwd, "docker"),
    `#!/bin/sh
echo "$*" >> calls
case "$*" in
  "buildx inspect ploydok-dev") cat builder ;;
  "buildx inspect --bootstrap "*) test ! -f fail-bootstrap ;;
esac
`,
    { mode: 0o700 }
  )
  const calls = join(cwd, "calls")
  const builder = join(cwd, "builder")
  writeFileSync(builder, "Driver: docker-container")
  run("infra-up")
  expect(readFileSync(calls, "utf8")).toMatch(
    /buildx rm ploydok-dev\nbuildx create --name ploydok-dev --driver remote docker-container:\/\/ploydok-buildkitd\n/
  )

  writeFileSync(calls, "")
  writeFileSync(builder, "Endpoint: docker-container://ploydok-buildkitd")
  run("infra-up")
  expect(readFileSync(calls, "utf8")).not.toMatch(/buildx (rm|create)/)

  // Stopping Compose stops BuildKit: no separate builder to stop or pin.
  writeFileSync(calls, "")
  run("infra-stop")
  expect(readFileSync(calls, "utf8")).not.toContain("buildx")

  writeFileSync(join(cwd, "fail-bootstrap"), "")
  expect(make("infra-up").exitCode).not.toBe(0)
})
