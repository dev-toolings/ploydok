// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Railpack prepare path.
 *
 * `railpack prepare` analyses the workspace and writes a build plan. It never
 * opens a Docker daemon. The platform BuildKit path then builds that plan with
 * the matching Railpack frontend (`gateway.v0`).
 *
 * Inspired by dokploy/packages/server/src/utils/builders/railpack.ts.
 */
import { createHash } from "node:crypto"
import { chmod, mkdir, mkdtemp, rename, rm } from "node:fs/promises"
import { existsSync } from "node:fs"
import path from "node:path"
import os from "node:os"

export const RAILPACK_VERSION = "0.46.2"
export const RAILPACK_FRONTEND = `ghcr.io/railwayapp/railpack-frontend:v${RAILPACK_VERSION}`

const RAILPACK_CHECKSUMS: Record<string, string> = {
  "x86_64-unknown-linux-musl":
    "95342c705a29a0bed31108d03726dbdfb9d4e128464926e13430ce2cf3ebca6c",
  "arm64-unknown-linux-musl":
    "0b78b33ae8c3331a8442a0956959dea3b5febda0de1525d8c088c7544c779984",
  "x86_64-apple-darwin":
    "92bd4a80e90cdd6b301fc4b8d9bc7f0ffd1862ecf579abcea50c5e587de438b1",
  "arm64-apple-darwin":
    "e7247df2e6dadcf6d9dd67be818158b1241df6d8d1c62c9d13f13e46fcaa5476",
}

export interface RailpackPrepareOptions {
  workspacePath: string
  rootDir?: string
  cacheDir?: string
  installCmd?: string
  buildCmd?: string
  startCmd?: string
  buildEnv?: Record<string, string>
  onLog?: (line: string) => void
  signal?: AbortSignal
}

export interface RailpackPreparedPlan {
  contextDir: string
  planFile: string
  planDir: string
  frontend: string
  secretsHash: string
}

function railpackTarget(): string {
  const arch = process.arch === "arm64" ? "arm64" : "x86_64"
  if (process.platform === "darwin") return `${arch}-apple-darwin`
  return `${arch}-unknown-linux-musl`
}

export function railpackSecretsHash(
  env: Record<string, string> | undefined
): string {
  const hash = createHash("sha256")
  for (const key of Object.keys(env ?? {}).sort()) {
    hash.update(key)
    hash.update("=")
    hash.update(env![key] ?? "")
    hash.update("\n")
  }
  return hash.digest("hex")
}

export async function ensureRailpackInstalled(): Promise<string> {
  const which = Bun.spawn(["which", "railpack"], {
    stdout: "pipe",
    stderr: "pipe",
  })
  await which.exited
  if (which.exitCode === 0) {
    return (await new Response(which.stdout).text()).trim()
  }

  if (
    process.env["NODE_ENV"] === "production" ||
    process.env["NODE_ENV"] === "prod"
  ) {
    throw new Error(
      "railpack is missing from the production image; refusing an unpinned runtime download"
    )
  }

  const binDir = path.join(os.homedir(), ".ploydok-dev", "bin")
  const binPath = path.join(binDir, "railpack")
  if (existsSync(binPath)) return binPath

  if (!railpackInstallPromise) {
    railpackInstallPromise = downloadRailpack(binDir, binPath).finally(() => {
      railpackInstallPromise = null
    })
  }
  return railpackInstallPromise
}

let railpackInstallPromise: Promise<string> | null = null

async function downloadRailpack(
  binDir: string,
  binPath: string
): Promise<string> {
  await mkdir(binDir, { recursive: true })
  const target = railpackTarget()
  const checksum = RAILPACK_CHECKSUMS[target]
  if (!checksum) {
    throw new Error(`unsupported Railpack architecture: ${target}`)
  }
  const tarName = `railpack-v${RAILPACK_VERSION}-${target}.tar.gz`
  const url = `https://github.com/railwayapp/railpack/releases/download/v${RAILPACK_VERSION}/${tarName}`
  const res = await fetch(url)
  if (!res.ok) {
    throw new Error(`railpack download failed (${res.status}): ${url}`)
  }

  const tmpDir = path.join(
    binDir,
    `.railpack-install-${process.pid}-${Date.now()}`
  )
  await mkdir(tmpDir, { recursive: true })
  const tmpTar = path.join(tmpDir, tarName)
  const buf = Buffer.from(await res.arrayBuffer())
  const digest = createHash("sha256").update(buf).digest("hex")
  if (digest !== checksum) {
    await rm(tmpDir, { recursive: true, force: true })
    throw new Error(`railpack checksum mismatch for ${tarName}`)
  }
  await Bun.write(tmpTar, buf)

  const tar = Bun.spawn(["tar", "-xzf", tmpTar, "-C", tmpDir], {
    stdout: "pipe",
    stderr: "pipe",
  })
  const tarCode = await tar.exited
  if (tarCode !== 0) {
    const stderr = await new Response(tar.stderr).text()
    await rm(tmpDir, { recursive: true, force: true })
    throw new Error(`railpack tar extraction failed (${tarCode}): ${stderr}`)
  }

  const tmpBin = path.join(tmpDir, "railpack")
  await chmod(tmpBin, 0o755)
  await rename(tmpBin, binPath)
  await rm(tmpDir, { recursive: true, force: true })
  await chmod(binPath, 0o755)
  return binPath
}

async function pipeLogs(
  stream: ReadableStream<Uint8Array>,
  onLog?: (line: string) => void
): Promise<void> {
  const reader = stream.getReader()
  const dec = new TextDecoder()
  let buf = ""
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buf += dec.decode(value, { stream: true })
    let i: number
    while ((i = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, i)
      buf = buf.slice(i + 1)
      onLog?.(line)
    }
  }
  if (buf) onLog?.(buf)
}

export function railpackPrepareArgs(
  opts: RailpackPrepareOptions,
  planFile: string,
  infoFile: string
): string[] {
  const ctx = path.join(opts.workspacePath, opts.rootDir ?? ".")
  const args = ["prepare", ctx, "--plan-out", planFile, "--info-out", infoFile]
  if (opts.installCmd)
    args.push("--env", `RAILPACK_INSTALL_CMD=${opts.installCmd}`)
  if (opts.buildCmd) args.push("--env", `RAILPACK_BUILD_CMD=${opts.buildCmd}`)
  if (opts.startCmd) args.push("--env", `RAILPACK_START_CMD=${opts.startCmd}`)
  for (const [key, value] of Object.entries(opts.buildEnv ?? {})) {
    args.push("--env", `${key}=${value}`)
  }
  return args
}

export async function railpackPrepare(
  opts: RailpackPrepareOptions
): Promise<RailpackPreparedPlan> {
  const bin = await ensureRailpackInstalled()
  const contextDir = path.join(opts.workspacePath, opts.rootDir ?? ".")
  const outputParent = opts.cacheDir ? path.dirname(opts.cacheDir) : os.tmpdir()
  await mkdir(outputParent, { recursive: true })
  if (opts.cacheDir) await mkdir(opts.cacheDir, { recursive: true })
  const planDir = await mkdtemp(
    path.join(outputParent, ".ploydok-railpack-plan-")
  )
  const planFile = path.join(planDir, "railpack-plan.json")
  const infoFile = path.join(planDir, "railpack-info.json")
  const args = railpackPrepareArgs(opts, planFile, infoFile)

  const proc = Bun.spawn([bin, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      ...(opts.buildEnv ?? {}),
    },
    ...(opts.signal ? { signal: opts.signal } : {}),
  })

  await Promise.all([
    pipeLogs(proc.stdout as ReadableStream<Uint8Array>, opts.onLog),
    pipeLogs(proc.stderr as ReadableStream<Uint8Array>, opts.onLog),
  ])

  const code = await proc.exited
  if (code !== 0) {
    await rm(planDir, { recursive: true, force: true })
    throw new Error(`railpack prepare failed (exit ${code})`)
  }
  if (!existsSync(planFile)) {
    await rm(planDir, { recursive: true, force: true })
    throw new Error("railpack prepare produced no build plan")
  }

  return {
    contextDir,
    planFile,
    planDir,
    frontend: RAILPACK_FRONTEND,
    secretsHash: railpackSecretsHash(opts.buildEnv),
  }
}
