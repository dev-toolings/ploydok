// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from "bun:test"
import { recommendDeleteConcurrency, recommendDeployCapacity } from "../../src/worker/deploy-capacity"

const MiB = 1024 ** 2
const host = {
  cpu_count: 3,
  load_1: 0.44,
  mem_total_bytes: 3915 * MiB,
  mem_available_bytes: 2636 * MiB,
  error: "",
}

test("reserves CPU and RAM on small, medium and large servers", () => {
  expect(recommendDeployCapacity(host).recommended).toBe(2)
  expect(recommendDeployCapacity({ ...host, cpu_count: 1 }).recommended).toBe(1)
  expect(recommendDeployCapacity({ ...host, cpu_count: 12 }).recommended).toBe(
    2
  )
  const big = {
    ...host,
    cpu_count: 8,
    mem_total_bytes: 16384 * MiB,
    mem_available_bytes: 12288 * MiB,
  }
  expect(recommendDeployCapacity(big).recommended).toBe(7)
  expect(recommendDeployCapacity({ ...big, load_1: 5.2 }).recommended).toBe(2)
  expect(
    recommendDeployCapacity({
      ...big,
      cpu_count: 64,
      mem_total_bytes: 65536 * MiB,
      mem_available_bytes: 32768 * MiB,
    }).recommended
  ).toBe(16)
})

test("deletes more apps at once on a free server, one at a time on a busy one", () => {
  const free = { cpus: 4, load: 0.5, totalMiB: 8192, availableMiB: 4096 }
  for (const [change, expected] of [
    [{}, 6],
    [{ cpus: 2 }, 2],
    [{ cpus: 1 }, 1],
    [{ cpus: 64 }, 8],
    [{ load: 4 }, 1],
    [{ availableMiB: 511 }, 1],
  ] as const)
    expect(recommendDeleteConcurrency({ ...free, ...change })).toBe(expected)
  expect(recommendDeleteConcurrency(null)).toBe(1)
})

test("available memory and CPU load independently limit new starts", () => {
  for (const [free, slots] of [
    [256, 1],
    [2514, 1],
    [2559, 1],
    [2560, 2],
  ] as const) {
    expect(
      recommendDeployCapacity({ ...host, mem_available_bytes: free * MiB })
        .recommended
    ).toBe(slots)
  }
  expect(recommendDeployCapacity({ ...host, load_1: 3 }).recommended).toBe(1)
})

test("only passive Swarm checks can overlap the next build on a small host", () => {
  const small = { ...host, mem_available_bytes: 2100 * MiB }
  expect(recommendDeployCapacity(small).recommended).toBe(1)
  expect(recommendDeployCapacity(small, 1).recommended).toBe(2)
  expect(recommendDeployCapacity(small, 2).recommended).toBe(3)
  expect(recommendDeployCapacity(small, 3).recommended).toBe(3)
  expect(recommendDeployCapacity({ ...small, load_1: 3 }, 2).recommended).toBe(
    1
  )
  expect(
    recommendDeployCapacity({ ...small, mem_available_bytes: 1535 * MiB }, 2)
      .recommended
  ).toBe(1)
  expect(
    recommendDeployCapacity({ ...small, cpu_count: 1 }, 2).recommended
  ).toBe(1)
  expect(recommendDeployCapacity(null, 2).recommended).toBe(1)
})

test("absent or invalid host measurements admit just one deployment", () => {
  for (const sample of [
    null,
    { ...host, error: "partial" },
    { ...host, cpu_count: 0 },
    { ...host, mem_available_bytes: -1 },
    { ...host, mem_available_bytes: 5000 * MiB },
    { ...host, load_1: Number.NaN },
    { ...host, mem_total_bytes: Infinity },
  ]) {
    expect(recommendDeployCapacity(sample)).toEqual({
      recommended: 1,
      host: null,
    })
  }
})
