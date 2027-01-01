// SPDX-License-Identifier: AGPL-3.0-only
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { expect, it } from "bun:test"
import { directorySizes } from "../../src/disk/directory-size"

it("measures each folder, and says when it cannot", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ploydok-size-"))
  try {
    expect(await directorySizes(dir)).toEqual([])
    await mkdir(path.join(dir, "app-1", "cache"), { recursive: true })
    await writeFile(path.join(dir, "app-1", "cache", "file"), new Uint8Array(1 << 20).fill(1))
    const sizes = await directorySizes(dir)
    expect(sizes?.map(({ name }) => name)).toEqual(["app-1"])
    expect(sizes![0]!.bytes).toBeGreaterThanOrEqual(1 << 20)
    expect(await directorySizes(path.join(dir, "missing"))).toBeNull()
  } finally {
    await rm(dir, { recursive: true })
  }
})
