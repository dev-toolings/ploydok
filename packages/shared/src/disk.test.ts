// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "bun:test"
import { diskShares } from "./disk"
import type { StorageItem } from "./disk"

const item = (owner: StorageItem["owner"], bytes: number): StorageItem => ({
  owner,
  kind: "volume",
  name: "",
  bytes,
})

describe("diskShares", () => {
  it("adds up to the used disk, the remainder being the system", () => {
    const shares = diskShares({
      usedBytes: 500,
      items: [item("platform", 100), item("apps", 50), item("apps", 200)],
    })!
    expect(shares.map(({ owner, bytes }) => [owner, bytes])).toEqual([
      ["apps", 250],
      ["platform", 100],
      ["system", 150],
    ])
    expect(shares[0]!.items.map(({ bytes }) => bytes)).toEqual([200, 50])
  })

  it("shows nothing rather than a wrong split", () => {
    expect(diskShares(null)).toBeNull()
    expect(diskShares({ usedBytes: 500, items: [item("apps", 600)] })).toBeNull()
  })
})
