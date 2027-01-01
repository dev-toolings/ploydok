// SPDX-License-Identifier: AGPL-3.0-only
import { instance_settings, type Db } from "@ploydok/db"
import type { Job, Queue, Worker } from "bullmq"
import { eq } from "drizzle-orm"
import type { HostStatsBody } from "../observability/host-stats-body"
import { workerLog } from "./logger"

const MiB = 1024 ** 2

// Admission budgets, not resource limits on the containers themselves.
export const DEPLOY_CAPACITY = {
  min: 1,
  max: 16,
  intervalMs: 15_000,
  reservedCpus: 1,
  systemMiB: 1024,
  freeMiB: 512,
  perDeployMiB: 1024,
} as const

// Redis enforces the lower, dynamic ceiling. Increasing it does not signal a
// blocked BullMQ consumer, so check an existing backlog once per second.
export const DEPLOY_WORKER_OPTIONS = {
  concurrency: DEPLOY_CAPACITY.max,
  autorun: false,
  drainDelay: 1,
} as const

type Sample = Pick<
  HostStatsBody,
  "cpu_count" | "mem_total_bytes" | "mem_available_bytes" | "load_1" | "error"
>
type DeployQueue = Pick<
  Queue,
  "getGlobalConcurrency" | "setGlobalConcurrency" | "getJobCounts" | "getActive"
>

// A stalled job can keep its progress when BullMQ starts another attempt.
function healthMarker(job: Pick<Job, "attemptsStarted">) {
  return `swarm-health:${job.attemptsStarted}`
}

export function recommendDeployCapacity(
  sample: Sample | null,
  healthWaits = 0
) {
  const policy = DEPLOY_CAPACITY
  if (
    !sample ||
    sample.error ||
    !Number.isSafeInteger(sample.cpu_count) ||
    sample.cpu_count < 1 ||
    !Number.isFinite(sample.load_1) ||
    sample.load_1 < 0 ||
    !Number.isFinite(sample.mem_total_bytes) ||
    sample.mem_total_bytes <= 0 ||
    !Number.isFinite(sample.mem_available_bytes) ||
    sample.mem_available_bytes < 0 ||
    sample.mem_available_bytes > sample.mem_total_bytes
  ) {
    return { recommended: policy.min, host: null }
  }
  const host = {
    cpus: sample.cpu_count,
    load: sample.load_1,
    totalMiB: Math.floor(sample.mem_total_bytes / MiB),
    availableMiB: Math.floor(sample.mem_available_bytes / MiB),
  }
  // The host sample already reflects running work. A job count says nothing
  // about how much RAM that job has consumed or will still need.
  const cpuSlots =
    host.cpus - Math.max(policy.reservedCpus, Math.ceil(host.load))
  const memorySlots = Math.floor(
    (host.totalMiB - policy.systemMiB) / policy.perDeployMiB
  )
  const availableSlots = Math.floor(
    (host.availableMiB - policy.freeMiB) / policy.perDeployMiB
  )
  const buildSlots = Math.max(
    policy.min,
    Math.min(policy.max, cpuSlots, memorySlots, availableSlots)
  )
  // Keep the build budget intact while Swarm monitors earlier services. Never
  // overlap on a saturated host or consume the reserve for the next build.
  const recommended =
    host.load < host.cpus && availableSlots > 0 && memorySlots > 0
      ? Math.min(policy.max, host.cpus, buildSlots + healthWaits)
      : buildSlots
  return { recommended, host }
}

const MAX_DELETIONS = 8

/** Apps deleted at once. A deletion mostly waits for containers to stop, so a
 * free CPU carries two of them. A busy or unmeasured host gets one. */
export function recommendDeleteConcurrency(
  host: ReturnType<typeof recommendDeployCapacity>["host"]
): number {
  if (!host || host.availableMiB < DEPLOY_CAPACITY.freeMiB) return 1
  const freeCpus = host.cpus - Math.ceil(host.load)
  return Math.max(1, Math.min(MAX_DELETIONS, freeCpus * 2))
}

/** One controller per API process. Redis enforces one limit across replicas. */
export class DeployCapacity {
  private pending = Promise.resolve()

  constructor(
    private readonly db: Pick<Db, "insert" | "select">,
    private readonly queue: DeployQueue,
    private readonly readHost: () => Promise<Sample>
  ) {}

  async status() {
    const [rows, limit, counts, sample] = await Promise.all([
      this.db
        .select({ override: instance_settings.deploy_concurrency })
        .from(instance_settings)
        .where(eq(instance_settings.id, "singleton")),
      this.queue.getGlobalConcurrency(),
      this.queue.getJobCounts("active", "waiting"),
      this.readHost().catch(() => null),
    ])
    const active =
      (counts.active ?? 0) > 0
        ? await this.queue.getActive(0, DEPLOY_CAPACITY.max - 1)
        : []
    const healthWaits = active.filter(
      (job) => job.progress === healthMarker(job)
    ).length
    return {
      override: rows[0]?.override ?? null,
      limit,
      active: counts.active ?? 0,
      waiting: counts.waiting ?? 0,
      min: DEPLOY_CAPACITY.min,
      max: DEPLOY_CAPACITY.max,
      ...recommendDeployCapacity(sample, healthWaits),
    }
  }

  async setHealthWait(
    job: Pick<Job, "id" | "attemptsStarted" | "updateProgress">,
    waiting: boolean
  ) {
    // The deploy job and its app lease stay active. All API replicas can see
    // the same phase without relying on process-local counters.
    try {
      await job.updateProgress(waiting ? healthMarker(job) : 0)
      await this.sync()
    } catch (err) {
      // Scheduling is best effort. Never skip or mask the actual health check.
      workerLog.warn(
        { err, jobId: job.id },
        "deploy health capacity refresh failed"
      )
    }
  }

  // Serialize the timer and admin saves so a slow sample cannot undo a save.
  sync(override?: number | null) {
    const result = this.pending.then(async () => {
      if (override !== undefined) {
        const settings = {
          deploy_concurrency: override,
          updated_at: new Date(),
        }
        await this.db
          .insert(instance_settings)
          .values({ id: "singleton", ...settings })
          .onConflictDoUpdate({ target: instance_settings.id, set: settings })
      }
      const state = await this.status()
      const limit = state.override ?? state.recommended
      if (state.limit !== limit) {
        await this.queue.setGlobalConcurrency(limit)
        workerLog.info({ ...state, limit }, "deploy capacity changed")
      }
      return { ...state, limit }
    })
    this.pending = result.then(
      () => {},
      () => {}
    )
    return result
  }

  start(
    worker: Pick<Worker, "run">,
    deleteWorker?: Pick<Worker, "concurrency">
  ) {
    let stopped = false
    let started = false
    let timer: ReturnType<typeof setTimeout>
    const tick = async () => {
      try {
        const { host } = await this.sync()
        if (deleteWorker)
          deleteWorker.concurrency = recommendDeleteConcurrency(host)
        // Never start claiming a backlog before Redis has the server limit.
        if (!stopped && !started) {
          started = true
          void worker.run().catch((err) => {
            workerLog.error({ err }, "deploy worker stopped")
            started = false
          })
        }
      } catch (err) {
        workerLog.warn({ err }, "deploy capacity refresh failed")
      }
      if (!stopped) timer = setTimeout(tick, DEPLOY_CAPACITY.intervalMs)
    }
    void tick()
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }
}
