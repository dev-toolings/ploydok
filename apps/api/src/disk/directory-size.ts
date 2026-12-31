// SPDX-License-Identifier: AGPL-3.0-only
import { childLogger } from "../logger"

const log = childLogger("disk.directory-size")

/** Allocated size, measured outside the event loop. Null when unavailable. */
export async function directoryBytes(dir: string): Promise<number | null> {
  try {
    const du = Bun.spawn(["du", "-sxk", dir], {
      stdout: "pipe",
      stderr: "ignore",
      timeout: 60_000,
    })
    // A build that removes files meanwhile only changes the exit code.
    const kib = Number.parseInt(await new Response(du.stdout).text(), 10)
    return Number.isFinite(kib) ? kib * 1024 : null
  } catch (err) {
    log.warn({ err }, "build folder size unavailable")
    return null
  }
}
