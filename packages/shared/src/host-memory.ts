// SPDX-License-Identifier: AGPL-3.0-only
import { z } from "zod"

export const MemoryItemSchema = z.object({
  owner: z.enum(["apps", "platform", "system"]),
  // "app", "database", "service", "preview", "platform", "host", "reserve" or "rest".
  kind: z.string(),
  // The name of the resource, or the technical one when it has no other.
  name: z.string(),
  bytes: z.number().nonnegative(),
  // Replicas added together.
  count: z.number().int().positive(),
})
export type MemoryItem = z.infer<typeof MemoryItemSchema>

export const MemoryDetailSchema = z.object({
  usedBytes: z.number().nonnegative(),
  totalBytes: z.number().nonnegative(),
  // The items add up to `usedBytes`. Null while the containers are measured.
  items: z.array(MemoryItemSchema).nullable(),
})
export type MemoryDetail = z.infer<typeof MemoryDetailSchema>

/**
 * Adds what no item explains, the Linux kernel and its drivers. Null rather than a wrong
 * detail when the items exceed the used memory: containers are read less often
 * than the host.
 */
export function completeMemory(
  usedBytes: number,
  items: MemoryItem[]
): MemoryItem[] | null {
  const rest = usedBytes - items.reduce((sum, item) => sum + item.bytes, 0)
  if (rest < 0) return null
  return [
    ...items,
    { owner: "system" as const, kind: "rest", name: "", bytes: rest, count: 1 },
  ].sort((a, b) => b.bytes - a.bytes)
}
