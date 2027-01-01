// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from "bun:test"
import { waitForDependency } from "../src/boot-dependencies"

test("Swarm DNS, TCP and Postgres startup must settle before migrations", async () => {
  const errors = ["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "57P03"]
  let probes = 0
  await waitForDependency(
    "postgres",
    async () => {
      probes++
      const code = errors.shift()
      if (code) throw Object.assign(new Error(), { code })
    },
    1_000,
    1
  )
  expect(probes).toBe(5)
})

test("Redis must answer a command once its data is loaded", async () => {
  let probes = 0
  await waitForDependency(
    "redis",
    async () => {
      if (++probes === 1)
        throw new Error("LOADING Redis is loading the dataset in memory")
    },
    1_000,
    1
  )
  expect(probes).toBe(2)
})

test.each(["28P01", "3D000", "WRONGPASS", "NOAUTH"])(
  "does not retry or print credentials on %s",
  async (code) => {
    let probes = 0
    const check = waitForDependency(
      "postgres",
      async () => {
        probes++
        throw Object.assign(new Error("confidential details"), { code })
      },
      1_000,
      1
    )
    await expect(check).rejects.toThrow(/^postgres startup check failed$/)
    expect(probes).toBe(1)
  }
)

test("a missing service cannot hold startup indefinitely", async () => {
  const check = waitForDependency(
    "redis",
    async () => {
      throw Object.assign(new Error(), { code: "ENOTFOUND" })
    },
    4,
    1
  )
  await expect(check).rejects.toThrow("redis was not ready in time")
})

test("a server that accepts TCP but replies too late exhausts the budget", async () => {
  const check = waitForDependency("postgres", () => Bun.sleep(70), 8)
  await expect(check).rejects.toThrow("postgres was not ready in time")
}, 250)
