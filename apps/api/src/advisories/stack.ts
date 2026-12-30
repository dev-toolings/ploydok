// SPDX-License-Identifier: AGPL-3.0-only
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { sql } from "drizzle-orm"
import type { Db, Redis } from "@ploydok/db"
import { childLogger } from "../logger"

const log = childLogger("platform-stack")
const LOOKUP_TIMEOUT_MS = 8_000
const LOOKUP_CONCURRENCY = 8

// Rebuilt by every advisory refresh, so losing the key only delays the page.
export const STACK_KEY = "platform:stack"

export type StackEcosystem = "platform" | "engine" | "npm" | "crates.io"

export interface StackComponent {
  ecosystem: StackEcosystem
  name: string
  current: string
  /** Null when the registry did not answer. */
  latest: string | null
  updateAvailable: boolean
  /** End of support date of this release line, when it is published. */
  eol: string | null
}

export interface PlatformStack {
  checkedAt: string
  components: StackComponent[]
}

type Dependency = Pick<StackComponent, "ecosystem" | "name" | "current">
type FetchLike = (url: string, init?: RequestInit) => Promise<Response>

/** Production dependencies declared by the workspaces of a bun.lock. */
export function directNpmDependencies(lockText: string): Dependency[] {
  // bun.lock is JSON with trailing commas.
  const lock = JSON.parse(lockText.replace(/,(\s*[}\]])/g, "$1")) as {
    workspaces?: Record<
      string,
      { name?: string; dependencies?: Record<string, string> }
    >
    packages?: Record<string, [string, ...unknown[]]>
  }
  const found = new Map<string, Dependency>()
  for (const workspace of Object.values(lock.workspaces ?? {})) {
    for (const name of Object.keys(workspace.dependencies ?? {})) {
      // A nested entry wins over the hoisted one, as in module resolution.
      const spec = (lock.packages?.[`${workspace.name}/${name}`] ??
        lock.packages?.[name])?.[0]
      const at = spec?.lastIndexOf("@") ?? -1
      if (!spec || at <= 0) continue
      const version = spec.slice(at + 1)
      if (!/^\d/.test(version)) continue
      const resolved = spec.slice(0, at)
      found.set(`${resolved}@${version}`, {
        ecosystem: "npm",
        name: resolved,
        current: version,
      })
    }
  }
  return [...found.values()]
}

/** Dependencies declared by the workspace crates of a Cargo.lock. */
export function directCrates(lockText: string): Dependency[] {
  const crates = lockText
    .split("[[package]]")
    .slice(1)
    .map((block) => ({
      name: block.match(/^name = "([^"]+)"/m)?.[1] ?? "",
      version: block.match(/^version = "([^"]+)"/m)?.[1] ?? "",
      // Workspace members are the only packages without a source.
      local: !/^source = /m.test(block),
      dependencies: [
        ...(block
          .match(/^dependencies = \[([\s\S]*?)^\]/m)?.[1]
          ?.matchAll(/"([^"]+)"/g) ?? []),
      ].map((match) => match[1] ?? ""),
    }))
  const found = new Map<string, Dependency>()
  for (const dependency of crates
    .filter((crate) => crate.local)
    .flatMap((crate) => crate.dependencies)) {
    // The version is only written when several ones are locked.
    const [name, version] = dependency.split(" ")
    const crate = crates.find(
      (item) => item.name === name && (!version || item.version === version)
    )
    if (!crate || crate.local) continue
    found.set(`${crate.name}@${crate.version}`, {
      ecosystem: "crates.io",
      name: crate.name,
      current: crate.version,
    })
  }
  return [...found.values()]
}

/** False when either side is not a numeric version (a dev build, "unknown"). */
export function isNewer(latest: string | null, current: string): boolean {
  if (!latest || !/^\d/.test(latest) || !/^\d/.test(current)) return false
  return Bun.semver.order(padded(latest), padded(current)) > 0
}

// PostgreSQL versions have two parts, which semver rejects.
function padded(version: string): string {
  return /^\d+\.\d+$/.test(version) ? `${version}.0` : version
}

function crateIndexPath(name: string): string {
  const id = name.toLowerCase()
  if (id.length <= 2) return `${id.length}/${id}`
  if (id.length === 3) return `3/${id[0]}/${id}`
  return `${id.slice(0, 2)}/${id.slice(2, 4)}/${id}`
}

async function lookup(
  dependency: Dependency,
  fetchImpl: FetchLike
): Promise<{ latest: string | null; eol: string | null }> {
  const get = async (url: string) => {
    const response = await fetchImpl(url, {
      headers: { "user-agent": "ploydok" },
      signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    return response
  }
  const { ecosystem, name, current } = dependency
  if (ecosystem === "npm") {
    const tags = (await (
      await get(
        `https://registry.npmjs.org/-/package/${name.replace("/", "%2F")}/dist-tags`
      )
    ).json()) as { latest?: string }
    return { latest: tags.latest ?? null, eol: null }
  }
  if (ecosystem === "crates.io") {
    const index = await (
      await get(`https://index.crates.io/${crateIndexPath(name)}`)
    ).text()
    const versions = index
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { vers: string; yanked: boolean })
      .filter((item) => !item.yanked && !item.vers.includes("-"))
      .map((item) => item.vers)
      .sort(Bun.semver.order)
    return { latest: versions.at(-1) ?? null, eol: null }
  }
  if (ecosystem === "platform") {
    const release = (await (
      await get(
        "https://api.github.com/repos/dev-toolings/ploydok/releases/latest"
      )
    ).json()) as { tag_name?: string }
    return { latest: release.tag_name?.replace(/^v/, "") ?? null, eol: null }
  }
  // Only the same release line: a major upgrade needs a data migration.
  const [major, minor] = current.split(".")
  const line = name === "PostgreSQL" ? major : `${major}.${minor}`
  const release = (await (
    await get(`https://endoflife.date/api/${name.toLowerCase()}/${line}.json`)
  ).json()) as { latest?: string; eol?: string | boolean }
  return {
    latest: release.latest ?? null,
    eol: typeof release.eol === "string" ? release.eol : null,
  }
}

async function engineVersions(db: Db, redis: Redis): Promise<Dependency[]> {
  const rows = await db.execute<{ server_version: string }>(
    sql`SHOW server_version`
  )
  const info = await redis.info("server")
  return [
    { name: "PostgreSQL", raw: rows[0]?.server_version },
    { name: "Redis", raw: info.match(/^redis_version:(\S+)/m)?.[1] },
  ].flatMap(({ name, raw }) => {
    const current = raw?.match(/^\d+(\.\d+)+/)?.[0]
    return current ? [{ ecosystem: "engine" as const, name, current }] : []
  })
}

export async function withLatestVersions(
  dependencies: Dependency[],
  fetchImpl: FetchLike = fetch
): Promise<StackComponent[]> {
  const components: StackComponent[] = []
  for (let i = 0; i < dependencies.length; i += LOOKUP_CONCURRENCY) {
    components.push(
      ...(await Promise.all(
        dependencies.slice(i, i + LOOKUP_CONCURRENCY).map(async (item) => {
          const { latest, eol } = await lookup(item, fetchImpl).catch((err) => {
            log.warn({ err, name: item.name }, "latest version unavailable")
            return { latest: null, eol: null }
          })
          return {
            ...item,
            latest,
            eol,
            updateAvailable: isNewer(latest, item.current),
          }
        })
      ))
    )
  }
  return components
}

export async function refreshPlatformStack(
  db: Db,
  redis: Redis,
  rootDir: string
): Promise<number> {
  const read = (file: string) => {
    const absolute = path.join(rootDir, file)
    return existsSync(absolute) ? readFileSync(absolute, "utf8") : ""
  }
  const bunLock = read("bun.lock")
  const components = await withLatestVersions([
    {
      ecosystem: "platform",
      name: "Ploydok",
      current: Bun.env["PLOYDOK_BUILD_VERSION"] ?? "dev",
    },
    { ecosystem: "npm", name: "bun", current: Bun.version },
    ...(await engineVersions(db, redis)),
    ...(bunLock ? directNpmDependencies(bunLock) : []),
    ...directCrates(read("agent/Cargo.lock")),
  ])
  const stack: PlatformStack = {
    checkedAt: new Date().toISOString(),
    components,
  }
  await redis.set(STACK_KEY, JSON.stringify(stack))
  return components.length
}

/** Lowest published version above `current` that fixes the advisory. */
export function fixedVersion(
  advisory: unknown,
  packageName: string,
  current: string
): string | null {
  const affected = (
    advisory as {
      affected?: Array<{
        package?: { name?: string }
        ranges?: Array<{ type?: string; events?: Array<{ fixed?: string }> }>
      }>
    } | null
  )?.affected
  return (
    (affected ?? [])
      .filter((item) => item.package?.name === packageName)
      .flatMap((item) => item.ranges ?? [])
      .filter((range) => range.type !== "GIT")
      .flatMap((range) => range.events ?? [])
      .flatMap((event) => (event.fixed ? [event.fixed] : []))
      .filter((version) => isNewer(version, current))
      .sort((a, b) => Bun.semver.order(padded(a), padded(b)))[0] ?? null
  )
}
