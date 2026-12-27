// SPDX-License-Identifier: AGPL-3.0-only
export type Version = {
  id: number
  name: string
  created_at: string
  metadata: { container: { tags: string[] } }
}

export type Manifest = {
  manifests?: { digest: string }[]
  subject?: { digest: string }
}

const digest = /^sha256:[a-f0-9]{64}$/
const main = /^main-[a-f0-9]{7,40}$/
const candidate = /^candidate-[a-f0-9]{7,40}$/
const attachment = /^sha256-([a-f0-9]{64})(?:\.(?:sig|att|sbom))?$/

// Date.parse alone accepts ambiguous numbers and normalizes impossible dates.
function validCreatedAt(value: string) {
  return (
    typeof value === "string" &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().slice(0, 19) === value.slice(0, 19)
  )
}

export function planRetention(
  versions: Version[],
  manifests: Map<string, Manifest>,
  keep: number
): { keep: Version[]; remove: Version[] } {
  if (!Number.isSafeInteger(keep) || keep < 1)
    throw new Error("Invalid keep count")
  if (!Array.isArray(versions) || manifests.size !== versions.length) {
    throw new Error("Incomplete package snapshot")
  }

  const ids = new Set<number>()
  const tags = new Set<string>()
  const links = new Map<string, string[]>()
  const retained = new Set<string>()
  const mains: Version[] = []
  for (const version of versions) {
    const { id, name, created_at } = version
    const labels = version.metadata?.container?.tags
    const manifest = manifests.get(name)
    if (
      !Number.isSafeInteger(id) ||
      id < 1 ||
      ids.has(id) ||
      typeof name !== "string" ||
      !digest.test(name) ||
      links.has(name) ||
      !validCreatedAt(created_at) ||
      !Array.isArray(labels) ||
      !manifest ||
      typeof manifest !== "object" ||
      Array.isArray(manifest) ||
      (manifest.manifests !== undefined && !Array.isArray(manifest.manifests))
    ) {
      throw new Error("Invalid version or missing manifest")
    }
    ids.add(id)
    links.set(name, [])
    for (const tag of labels) {
      if (
        typeof tag !== "string" ||
        !/^\w[\w.-]{0,127}$/.test(tag) ||
        tags.has(tag)
      ) {
        throw new Error("Invalid or duplicate tag")
      }
      tags.add(tag)
    }
    if (labels.some((tag) => main.test(tag))) mains.push(version)
  }
  if (!mains.some((v) => v.metadata.container.tags.includes("edge"))) {
    throw new Error("Missing edge on a main version")
  }

  // Follow indexes only towards their children. Another index may share the
  // same platform manifest without being part of the retained release.
  function attach(subject: string, referrer: string) {
    const targets = links.get(subject)
    if (targets) targets.push(referrer)
    else retained.add(referrer)
  }
  for (const [name, manifest] of manifests) {
    const targets = links.get(name)!
    for (const child of manifest.manifests ?? []) {
      if (typeof child?.digest !== "string" || !digest.test(child.digest)) {
        throw new Error("Invalid manifest child")
      }
      targets.push(child.digest)
    }
    if (manifest.subject !== undefined) {
      const subject = manifest.subject?.digest
      if (typeof subject !== "string" || !digest.test(subject)) {
        throw new Error("Invalid manifest subject")
      }
      attach(subject, name)
      if (links.has(subject)) targets.push(subject)
    }
  }

  const newestFirst = (a: Version, b: Version) =>
    Date.parse(b.created_at) - Date.parse(a.created_at) || b.id - a.id
  for (const version of mains.sort(newestFirst).slice(0, keep)) {
    retained.add(version.name)
  }
  const sorted = [...versions].sort(newestFirst)
  for (const { name, metadata } of sorted) {
    for (const tag of metadata.container.tags) {
      if (main.test(tag) || candidate.test(tag)) continue
      const match = attachment.exec(tag)
      if (match) attach("sha256:" + match[1], name)
      else retained.add(name) // Includes edge, latest, semver and unknown tags.
    }
  }

  // A Set iterator visits newly added items once, even with subject cycles.
  for (const name of retained) {
    const targets = links.get(name)
    if (!targets) throw new Error("Missing retained manifest " + name)
    for (const target of targets) retained.add(target)
  }
  return {
    keep: sorted.filter((v) => retained.has(v.name)),
    remove: sorted.filter((v) => !retained.has(v.name)),
  }
}
