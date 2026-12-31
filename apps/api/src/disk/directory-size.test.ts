// SPDX-License-Identifier: AGPL-3.0-only
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { expect, it } from "bun:test"
import { directoryBytes } from "./directory-size"

it("measures a folder, and says when it cannot", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ploydok-size-"))
  try {
    await writeFile(path.join(dir, "file"), new Uint8Array(1 << 20).fill(1))
    expect(await directoryBytes(dir)).toBeGreaterThanOrEqual(1 << 20)
    expect(await directoryBytes(path.join(dir, "missing"))).toBeNull()
  } finally {
    await rm(dir, { recursive: true })
  }
})
