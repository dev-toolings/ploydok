// SPDX-License-Identifier: AGPL-3.0-only
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { type Manifest, planRetention, type Version } from "./ghcr-retention"

const packages = ["api", "web", "agent", "caddy", "adminer"].map(
  (name) => "ploydok-" + name
)
const api = (name: string) =>
  `orgs/dev-toolings/packages/container/${name}/versions`

type Registry = {
  list(name: string): Version[]
  inspect(name: string, digest: string): Manifest
  remove(name: string, id: number): Promise<void>
}

const registry: Registry = {
  list(name) {
    const pages = execFileSync(
      "gh",
      ["api", "--paginate", "--slurp", api(name) + "?per_page=100"],
      { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }
    )
    return JSON.parse(pages).flat()
  },
  inspect(name, digest) {
    const raw = execFileSync(
      "docker",
      [
        "buildx",
        "imagetools",
        "inspect",
        "--raw",
        `ghcr.io/dev-toolings/${name}@${digest}`,
      ],
      { encoding: "utf8" }
    )
    const doc = JSON.parse(raw)
    if (
      doc.schemaVersion !== 2 ||
      !(Array.isArray(doc.manifests) || Array.isArray(doc.layers))
    ) {
      throw new Error(`Unsupported registry object for ${name}@${digest}`)
    }
    return doc
  },
  async remove(name, id) {
    execFileSync("gh", ["api", "--method", "DELETE", api(name) + "/" + id])
    await Bun.sleep(1000)
  },
}

function snapshot(versions: Version[]) {
  return versions
    .map((v) => ({
      id: v.id,
      digest: v.name,
      tags: [...v.metadata.container.tags].sort(),
    }))
    .sort((a, b) => a.id - b.id)
}

export async function cleanup(
  client: Registry,
  env: Record<string, string | undefined>,
  log: (message: string) => void = () => {}
) {
  const {
    GITHUB_SHA: commit,
    KEEP_MAIN: count,
    DRY_RUN: preview,
    EXPECTED_PLAN: expected,
  } = env
  if (
    !commit ||
    !/^[a-f0-9]{40}$/.test(commit) ||
    !count ||
    !/^[1-9][0-9]*$/.test(count) ||
    (preview !== "true" && preview !== "false")
  )
    throw new Error("Invalid cleanup inputs")

  // Read every package before the first deletion. Never infer that a child
  // is unreferenced from its empty tag list.
  const plans = packages.map((name) => {
    const versions = client.list(name)
    log(`Inspecting ${name} versions=${versions.length}`)
    const manifests = new Map<string, Manifest>()
    for (const v of versions) {
      if (!/^sha256:[a-f0-9]{64}$/.test(v.name))
        throw new Error("Invalid digest")
      manifests.set(v.name, client.inspect(name, v.name))
    }
    const { keep, remove } = planRetention(versions, manifests, Number(count))
    const current = "main-" + commit.slice(0, 7)
    if (
      !keep.some(
        (v) =>
          v.metadata.container.tags.includes(current) &&
          v.metadata.container.tags.includes("edge")
      )
    ) {
      throw new Error(`${name} has not promoted this revision`)
    }
    const mains = keep
      .flatMap((v) =>
        v.metadata.container.tags.filter((t) => t.startsWith("main-"))
      )
      .sort()
    log(
      `${name} total=${versions.length} keep=${keep.length} remove=${remove.length} main=${mains.join(",")}`
    )
    for (const v of remove)
      log(
        `Proposed ${name} ${v.id} ${v.name} ${v.metadata.container.tags.join(",") || "untagged"}`
      )
    return { name, mains, keep: snapshot(keep), remove: snapshot(remove) }
  })
  if (new Set(plans.map((p) => p.mains.join(","))).size !== 1)
    throw new Error("Inconsistent main releases")
  const fingerprint = createHash("sha256")
    .update(JSON.stringify({ commit, count, plans }))
    .digest("hex")
  log("Cleanup plan " + fingerprint)
  if (preview === "true") return fingerprint
  if (fingerprint !== expected)
    throw new Error("Run a new preview before deletion")
  for (const plan of plans) {
    const all = [...plan.keep, ...plan.remove].sort((a, b) => a.id - b.id)
    if (
      JSON.stringify(snapshot(client.list(plan.name))) !== JSON.stringify(all)
    )
      throw new Error("Package changed since preview")
  }
  for (const { name, remove, keep } of plans) {
    for (const v of remove) {
      await client.remove(name, v.id)
      log(`Removed ${name} ${v.id}`)
    }
    if (JSON.stringify(snapshot(client.list(name))) !== JSON.stringify(keep))
      throw new Error(`Verify remaining versions of ${name}`)
    log(`Verified ${name} retained=${keep.length}`)
  }
  return fingerprint
}

if (import.meta.main) await cleanup(registry, process.env, console.log)
