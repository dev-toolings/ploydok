// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from "bun:test"
import { completeMemory } from "./host-memory"

const item = (bytes: number) => ({
  owner: "apps" as const,
  kind: "app",
  name: "shop",
  bytes,
  count: 1,
})

it("adds up to the used memory, largest first", () => {
  const items = completeMemory(100, [item(10), item(30)])!
  expect(items.map(({ kind, bytes }) => [kind, bytes])).toEqual([
    ["rest", 60],
    ["app", 30],
    ["app", 10],
  ])
})

it("shows nothing rather than a wrong detail", () => {
  expect(completeMemory(20, [item(30)])).toBeNull()
})
