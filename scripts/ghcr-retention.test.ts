// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from "bun:test"
import { planRetention, type Manifest, type Version } from "./ghcr-retention"

const hex = (id: number) => id.toString(16).padStart(64, "0")
const ref = (id: number) => ({ digest: "sha256:" + hex(id) })
const index = (...ids: number[]) => ({ manifests: ids.map(ref) })
const version = (id: number, ...tags: string[]): Version => ({
  id,
  name: ref(id).digest,
  created_at: new Date(id * 1_000).toISOString(),
  metadata: { container: { tags } },
})
const edge = version(10, "edge", "main-abcdef0", "candidate-" + "a".repeat(40))
const manifestMap = (versions: Version[]) =>
  new Map<string, Manifest>(versions.map((v) => [v.name, {}]))

test("keeps the newest main versions, release aliases and unknown tags", () => {
  const versions = [
    version(1, "main-abcdef1", "v1.0.0-rc.1"),
    version(2, "latest"),
    version(3, "main-abcdef3", "operator-pin"),
    version(4, "1.0.0"),
    version(5, "main-abcdef5", "candidate-abcdef5"),
    version(6, "candidate-" + "c".repeat(40)),
    version(7),
    version(8, "main-abcdef8"),
    edge,
  ]
  const manifests = manifestMap(versions)
  const plan = planRetention(versions, manifests, 2)
  expect(plan.keep.map((v) => v.id)).toEqual([10, 8, 4, 3, 2, 1])
  expect(plan.remove.map((v) => v.id)).toEqual([7, 6, 5])
  expect(planRetention([...versions].reverse(), manifests, 2)).toEqual(plan)
  expect(versions[0]?.id).toBe(1)
})

test("ranks main versions by date then id and keeps edge outside the window", () => {
  const versions = [
    { ...edge, created_at: "1970-01-01T00:00:00Z" },
    version(1, "main-1111111"),
    { ...version(2, "main-2222222"), created_at: "1970-01-01T00:00:05Z" },
    version(3, "main-3333333"),
    version(4, "main-4444444"),
    version(5, "main-5555555"),
  ]
  const plan = planRetention(versions, manifestMap(versions), 2)
  expect(plan.keep.map((v) => v.id)).toEqual([5, 2, 10])
})

test("walks retained indexes and referrers without rescuing stale parents of shared children", () => {
  const versions = [
    edge,
    version(1, "main-0123456"),
    version(2),
    version(3),
    version(4),
    version(5, "sha256-" + hex(3)),
    version(6, "sha256-" + hex(1) + ".sig", "sha256-" + hex(4) + ".att"),
    version(7, "sha256-" + hex(1) + ".sbom"),
    version(8),
    version(9),
  ]
  const manifests = manifestMap(versions)
  manifests.set(edge.name, index(2))
  manifests.set(ref(2).digest, index(3))
  manifests.set(ref(1).digest, index(2, 9))
  manifests.set(ref(4).digest, { subject: ref(3) })
  manifests.set(ref(5).digest, index(8))
  const plan = planRetention(versions, manifests, 1)
  expect(plan.remove.map((v) => v.id)).toEqual([9, 7, 1])
})

test("protects the subject of a pinned referrer and preserves genuine orphans", () => {
  const versions = [
    edge,
    version(1, "pinned"),
    version(2),
    version(3),
    version(4, "sha256-" + hex(99) + ".sig"),
  ]
  const manifests = manifestMap(versions)
  manifests.set(ref(1).digest, { subject: ref(2) })
  manifests.set(ref(3).digest, { subject: ref(99) })
  expect(planRetention(versions, manifests, 2).remove).toEqual([])
})

test("refuses incomplete or malformed snapshots before authorizing a deletion", () => {
  const stale = version(1)
  const versions = [edge, stale]
  const manifests = manifestMap(versions)
  for (const n of [0, -1, 1.5, NaN, Infinity]) {
    expect(() => planRetention(versions, manifests, n)).toThrow()
  }
  for (const rows of [
    [],
    [version(1, "edge"), version(2, "main-1234567")],
    [version(1, "main-1234567")],
    [edge, stale, stale],
    [edge, { ...stale, id: edge.id }],
    [edge, version(1, "main-abcdef0")],
    [edge, { ...stale, name: "unparseable" }],
    [edge, { ...stale, created_at: "invalid" }],
    [edge, { ...stale, created_at: "2026-02-31T00:00:00Z" }],
    [edge, { ...stale, created_at: "12" }],
    [edge, version(1, "")],
  ]) {
    expect(() => planRetention(rows, manifestMap(rows), 2)).toThrow()
  }
  manifests.delete(stale.name)
  expect(() => planRetention(versions, manifests, 2)).toThrow()
  for (const bad of [null, [], { manifests: false }, { subject: {} }]) {
    manifests.set(stale.name, bad as Manifest)
    expect(() => planRetention(versions, manifests, 2)).toThrow()
  }
  manifests.set(stale.name, index(99))
  manifests.set(edge.name, index(1))
  expect(() => planRetention(versions, manifests, 2)).toThrow()
})
