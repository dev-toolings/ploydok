// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from "bun:test"
import { Queue, Worker } from "bullmq"
import { createRedis, instance_settings } from "@ploydok/db"
import { sql } from "drizzle-orm"
import { makeTestDb, TEST_PG_URL } from "../helpers/db-helpers"
import { DeployCapacity, DEPLOY_WORKER_OPTIONS } from "../../src/worker/deploy-capacity"
import type { Job } from "bullmq"

const redisUrl = Bun.env["PLOYDOK_TEST_REDIS_URL"]
const MiB = 1024 ** 2

async function until(done: () => boolean | Promise<boolean>) {
  const end = Date.now() + 8_000
  while (!(await done())) {
    if (Date.now() > end) throw new Error("deployment state did not converge")
    await Bun.sleep(10)
  }
}

test.skipIf(!TEST_PG_URL || !redisUrl)(
  "two workers share capacity, drain on decrease and reload the saved setting",
  async () => {
    const { db, cleanup } = await makeTestDb()
    const connection = createRedis(redisUrl!)
    const options = { connection, prefix: "deploy-test-" + crypto.randomUUID() }
    const queue = new Queue("deploy", options)
    const release: Array<() => void> = []
    const jobs: Array<Job> = []
    const makeWorker = () =>
      new Worker(
        "deploy",
        (job) => {
          jobs.push(job)
          return new Promise<void>((resolve) => release.push(resolve))
        },
        { ...options, ...DEPLOY_WORKER_OPTIONS }
      )
    const workers = [makeWorker(), makeWorker()]
    try {
      await db.transaction(async (tx) => {
        // Never change real instance settings, even if a test DB is shared.
        await tx.execute(sql`CREATE TEMP TABLE instance_settings
          (LIKE public.instance_settings INCLUDING ALL) ON COMMIT DROP`)
        let load = 0.44
        let availableMiB = 2636
        const host = async () => ({
          cpu_count: 3,
          load_1: load,
          mem_total_bytes: 3915 * MiB,
          mem_available_bytes: availableMiB * MiB,
          error: "",
        })
        const capacity = new DeployCapacity(tx, queue, host)
        expect(await capacity.status()).toMatchObject({
          override: null,
          recommended: 2,
          limit: null,
        })
        await tx
          .insert(instance_settings)
          .values({ id: "singleton", max_apps_per_user: 12 })
        for (const invalid of [0, 17]) {
          await expect(
            tx.transaction(async (nested) => {
              await nested
                .update(instance_settings)
                .set({ deploy_concurrency: invalid })
            })
          ).rejects.toThrow()
        }
        await queue.addBulk(
          Array.from({ length: 5 }, (_, id) => ({ name: "test", data: { id } }))
        )
        const stops = workers.map((worker) => capacity.start(worker))
        try {
          await until(() => release.length >= 2)
          expect(await capacity.status()).toMatchObject({
            active: 2,
            waiting: 3,
            limit: 2,
          })
          // A running job does not create another slot under memory pressure.
          availableMiB = 2514
          expect(await capacity.sync()).toMatchObject({
            active: 2,
            recommended: 1,
            limit: 1,
          })
          availableMiB = 2636
          expect(await capacity.sync(1)).toMatchObject({ active: 2, limit: 1 })
          release[0]!()
          await until(async () => (await queue.getCompletedCount()) === 1)
          expect(await capacity.status()).toMatchObject({
            active: 1,
            waiting: 3,
            limit: 1,
          })
          expect(release).toHaveLength(2)
          const restarted = new DeployCapacity(tx, queue, host)
          expect(await restarted.sync()).toMatchObject({
            override: 1,
            limit: 1,
          })
          await capacity.sync(3)
          await until(() => release.length >= 4)
          expect(await capacity.status()).toMatchObject({
            active: 3,
            waiting: 1,
            limit: 3,
          })
          load = 4
          expect((await capacity.sync()).limit).toBe(3)
          expect((await capacity.sync(null)).limit).toBe(1)
          load = 0
          expect((await capacity.sync()).limit).toBe(2)
          for (const finish of release) finish()
          await until(() => release.length === 5)
          release[4]!()
          await until(async () => (await queue.getCompletedCount()) === 5)
          expect(await queue.getFailedCount()).toBe(0)
          expect(await tx.select().from(instance_settings)).toMatchObject([
            { deploy_concurrency: null, max_apps_per_user: 12 },
          ])

          // One build slot on a small host. Swarm still owns both earlier
          // jobs and the other controller must see their health checks too.
          jobs.length = release.length = 0
          availableMiB = 2100
          expect((await capacity.sync(1)).limit).toBe(1)
          await queue.addBulk(
            Array.from({ length: 4 }, (_, id) => ({
              name: "rollout",
              data: { id },
            }))
          )
          await until(() => jobs.length === 1)
          await jobs[0]!.updateProgress(
            `swarm-health:${jobs[0]!.attemptsStarted - 1}`
          )
          expect((await restarted.status()).recommended).toBe(1)
          await capacity.setHealthWait(jobs[0]!, true)
          expect(await restarted.sync()).toMatchObject({
            active: 1,
            waiting: 3,
            override: 1,
            limit: 1,
          })
          expect((await capacity.sync(null)).limit).toBe(2)
          await until(() => jobs.length === 2)
          await restarted.setHealthWait(jobs[1]!, true)
          await until(() => jobs.length === 3)
          expect(await capacity.sync()).toMatchObject({
            active: 3,
            waiting: 1,
            override: null,
            limit: 3,
          })
          await capacity.setHealthWait(jobs[0]!, false)
          release[0]!()
          await until(async () => (await queue.getCompletedCount()) === 6)
          expect(await restarted.sync()).toMatchObject({
            active: 2,
            waiting: 1,
            limit: 2,
          })
          await restarted.setHealthWait(jobs[1]!, false)
          expect((await capacity.sync()).limit).toBe(1)
          for (const finish of release) finish()
          await until(() => jobs.length === 4)
          release[3]!()
          await until(async () => (await queue.getCompletedCount()) === 9)
          expect(await queue.getFailedCount()).toBe(0)

          const offline = new DeployCapacity(tx, queue, async () => {
            throw new Error("offline")
          })
          expect(await offline.sync()).toMatchObject({ limit: 1, host: null })
          expect((await offline.sync(2)).limit).toBe(2)
        } finally {
          for (const stop of stops) stop()
        }
      })
    } finally {
      for (const finish of release) finish()
      await Promise.all(workers.map((worker) => worker.close(true)))
      await queue.obliterate({ force: true })
      await queue.close()
      await connection.quit()
      await cleanup()
    }
  },
  30_000
)
