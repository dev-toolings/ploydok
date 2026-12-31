// SPDX-License-Identifier: AGPL-3.0-only
import { childLogger } from "../logger"

const log = childLogger("disk.directory-size")

export interface DirectorySize {
  name: string
  bytes: number
}

/**
 * Allocated size of each folder in `root`, measured outside the event loop.
 * Null when `root` cannot be measured.
 */
export async function directorySizes(
  root: string
): Promise<DirectorySize[] | null> {
  try {
    const du = Bun.spawn(["du", "-xk", "--max-depth=1", root], {
      stdout: "pipe",
      stderr: "ignore",
      timeout: 60_000,
    })
    // A build that removes files meanwhile only changes the exit code. The
    // total comes last: without it, the measurement did not finish.
    const lines = (await new Response(du.stdout).text()).trim().split("\n")
    if (lines.pop()?.split("\t")[1] !== root) return null
    return lines.map((line) => {
      const [kib, path] = line.split("\t")
      return { name: path!.slice(root.length + 1), bytes: Number(kib) * 1024 }
    })
  } catch (err) {
    log.warn({ err, root }, "folder size unavailable")
    return null
  }
}
