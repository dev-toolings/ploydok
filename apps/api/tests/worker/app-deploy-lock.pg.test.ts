// SPDX-License-Identifier: AGPL-3.0-only
import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import { and, eq, gt } from "drizzle-orm"
import { nanoid } from "nanoid"
import { app_deploy_leases, apps, builds, projects, users } from "@ploydok/db"
import type { Db } from "@ploydok/db"
import { requestBuildCancellation } from "@ploydok/db/queries"
import { makeTestDb, TEST_PG_URL } from "../helpers/db-helpers"
import {
  lockAppLeases,
  claimAppForDeletion,
  DeployCancelledError,
  DeployLeaseLostError,
  DeployDeferredError,
  fenceDeploySideEffect,
  runOwnedDeployReconciliation,
  withAppDeployLease,
  withRoutingDeployLease,
} from "../../src/worker/app-deploy-lock"
import { stoppedUnlessDeleting } from "../../src/worker/runner"

const skip = !TEST_PG_URL
if (skip)
  console.log("[app-deploy-lock.pg] PLOYDOK_TEST_PG_URL not set: skipping")

describe.skipIf(skip)("durable deploy leases (Postgres)", () => {
  let db: Db
  let cleanup: () => Promise<void>
  const suffix = nanoid(8)
  const userId = `lease-user-${suffix}`
  const projectId = `lease-project-${suffix}`
  const appId = `lease-app-${suffix}`
  const build1 = `lease-build-1-${suffix}`
  const build2 = `lease-build-2-${suffix}`

  beforeAll(async () => {
    ;({ db, cleanup } = await makeTestDb())
    const now = new Date()
    await db.insert(users).values({
      id: userId,
      email: `${userId}@example.test`,
      display_name: "Lease Test",
      created_at: now,
      updated_at: now,
    })
    await db.insert(projects).values({
      id: projectId,
      owner_id: userId,
      name: "Lease Test",
      slug: projectId,
      created_at: now,
    })
    await db.insert(apps).values({
      id: appId,
      project_id: projectId,
      name: "Lease Test",
      slug: appId,
      created_at: now,
      updated_at: now,
    })
    await db.insert(builds).values({ id: build1, app_id: appId })
  })

  afterAll(async () => {
    await db
      .delete(users)
      .where(eq(users.id, userId))
      .catch(() => undefined)
    await cleanup()
  })

  it("defers a second build until the active deployment releases its lease", async () => {
    let release!: () => void
    let started!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const entered = new Promise<void>((resolve) => { started = resolve })
    const first = withAppDeployLease(db, appId, build1, async () => {
      started()
      await gate
      await db.update(builds).set({ status: "succeeded" }).where(eq(builds.id, build1))
    }, { purpose: "deploy", token: "worker-one" })
    await entered
    await db.insert(builds).values({ id: build2, app_id: appId })
    await expect(
      withAppDeployLease(db, appId, build1, async () => undefined, { purpose: "deploy" })
    ).rejects.toBeInstanceOf(DeployDeferredError)
    const [active] = await db.select().from(builds).where(eq(builds.id, build1))
    expect(active?.status).toBe("pending")
    expect(active?.finished_at).toBeNull()
    await expect(
      withAppDeployLease(db, appId, build2, async () => undefined, { purpose: "deploy" })
    ).rejects.toBeInstanceOf(DeployDeferredError)
    const [waiting] = await db.select().from(builds).where(eq(builds.id, build2))
    expect(waiting?.status).toBe("pending")
    expect(waiting?.finished_at).toBeNull()
    expect(waiting?.error_message).toContain("waiting for the active app deployment")
    release()
    await first
    await withAppDeployLease(db, appId, build2, async () => {
      await db.update(builds).set({ status: "succeeded" }).where(eq(builds.id, build2))
    }, { purpose: "deploy" })
    const [executed] = await db.select().from(builds).where(eq(builds.id, build2))
    expect(executed?.status).toBe("succeeded")
    expect(executed?.error_message).toBeNull()
  })

  it("grants a full lease after waiting longer than the lease for the app lock", async () => {
    const id = nanoid()
    await db.insert(builds).values({ id, app_id: appId, status: "succeeded" })
    let holding!: () => void
    const held = new Promise<void>((resolve) => { holding = resolve })
    const cleanupPass = db.transaction(async (tx) => {
      await lockAppLeases(tx as unknown as Db, appId)
      holding()
      await Bun.sleep(700)
    })
    await held
    let called = false
    await withAppDeployLease(db, appId, id, async () => {
      await fenceDeploySideEffect()
      called = true
    }, { purpose: "routing", leaseMs: 500 })
    expect(called).toBe(true)
    await cleanupPass
    await db.delete(builds).where(eq(builds.id, id))
  })

  it("locks a successful routing build without redeploying it or coalescing queued builds", async () => {
    const deployedId = nanoid()
    const pendingIds = [nanoid(), nanoid()]
    await db.insert(builds).values([
      { id: deployedId, app_id: appId, status: "succeeded" },
      ...pendingIds.map((id) => ({ id, app_id: appId, status: "pending" as const })),
    ])
    try {
      await expect(
        withAppDeployLease(db, appId, deployedId, async () => undefined, { purpose: "deploy" })
      ).rejects.toBeInstanceOf(DeployCancelledError)
      let called = false
      await withAppDeployLease(db, appId, deployedId, async () => {
        await fenceDeploySideEffect()
        called = true
      }, { purpose: "routing" })
      expect(called).toBe(true)
      const [deployed] = await db.select().from(builds).where(eq(builds.id, deployedId))
      expect(deployed?.status).toBe("succeeded")
      for (const id of pendingIds) {
        const [pending] = await db.select().from(builds).where(eq(builds.id, id))
        expect(pending?.status).toBe("pending")
        expect(pending?.error_message).toBeNull()
      }
    } finally {
      for (const id of [deployedId, ...pendingIds]) {
        await db.delete(builds).where(eq(builds.id, id))
      }
    }
  })

  it("maps a held or unsuccessful routing lease to null instead of throwing", async () => {
    const deployedId = nanoid()
    const queuedId = nanoid()
    await db.insert(builds).values([
      { id: deployedId, app_id: appId, status: "succeeded" },
      { id: queuedId, app_id: appId, status: "pending" },
    ])
    let release!: () => void
    let started!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const entered = new Promise<void>((resolve) => { started = resolve })
    try {
      // The Caddy reconciler and rollback fence the serving build this way.
      expect(await withRoutingDeployLease(db, appId, deployedId, async () => "routed")).toBe("routed")
      // A build that does not serve traffic cannot be fenced for routing.
      expect(await withRoutingDeployLease(db, appId, queuedId, async () => "routed")).toBeNull()
      // While a deployment owns the app, routing yields instead of failing.
      const deploying = withAppDeployLease(db, appId, queuedId, async () => {
        started()
        await gate
      }, { purpose: "deploy" })
      await entered
      expect(await withRoutingDeployLease(db, appId, deployedId, async () => "routed")).toBeNull()
      release()
      await deploying
      const leases = await db.select().from(app_deploy_leases)
        .where(and(eq(app_deploy_leases.app_id, appId), gt(app_deploy_leases.lease_until, new Date())))
      expect(leases).toHaveLength(0)
    } finally {
      release()
      for (const id of [deployedId, queuedId]) {
        await db.delete(builds).where(eq(builds.id, id))
      }
    }
  })

  it("lets routing act on a cancelled build only while it is recorded as online", async () => {
    const id = nanoid()
    await db.insert(builds).values({ id, app_id: appId, status: "cancelled", cancel_requested_at: new Date() })
    const route = () => withRoutingDeployLease(db, appId, id, async () => {
      await fenceDeploySideEffect()
      return "routed"
    })
    try {
      expect(await route()).toBeNull()
      await db.update(apps).set({ current_build_id: id }).where(eq(apps.id, appId))
      expect(await route()).toBe("routed")
    } finally {
      await db.update(apps).set({ current_build_id: null }).where(eq(apps.id, appId))
      await db.delete(builds).where(eq(builds.id, id))
    }
  })

  it("keeps every operation out of an app claimed for deletion", async () => {
    const liveId = nanoid()
    const queuedId = nanoid()
    await db.insert(builds).values([
      { id: liveId, app_id: appId, status: "succeeded" },
      { id: queuedId, app_id: appId, status: "pending" },
    ])
    try {
      await withRoutingDeployLease(db, appId, liveId, async () => {
        await db.update(apps).set({ status: "building" }).where(eq(apps.id, appId))
        expect(await claimAppForDeletion(db, appId)).toBe(false)
      })
      expect(await claimAppForDeletion(db, appId)).toBe(true)
      const [app] = await db.select().from(apps).where(eq(apps.id, appId))
      expect(app?.status).toBe("deleting")

      let ran = false
      const task = async () => { ran = true }
      expect(await withRoutingDeployLease(db, appId, liveId, task)).toBeNull()
      await expect(
        withAppDeployLease(db, appId, queuedId, task, { purpose: "deploy" })
      ).rejects.toBeInstanceOf(DeployCancelledError)
      expect(ran).toBe(false)
      const [queued] = await db.select().from(builds).where(eq(builds.id, queuedId))
      expect(queued).toMatchObject({ status: "cancelled", error_message: "The app is being deleted" })
    } finally {
      await db.update(apps).set({ status: "created" }).where(eq(apps.id, appId))
      for (const id of [liveId, queuedId]) await db.delete(builds).where(eq(builds.id, id))
    }
  })

  it("makes an operation wait for a workspace deletion, even over an expired lease", async () => {
    const liveId = nanoid()
    await db.insert(builds).values({ id: liveId, app_id: appId, status: "succeeded" })
    await db.insert(app_deploy_leases).values({
      app_id: appId, build_id: liveId, lease_token: "crashed",
      heartbeat_at: new Date(0), lease_until: new Date(0),
    })
    let ran = false
    let restart: Promise<unknown> | undefined
    try {
      await db.transaction(async (tx) => {
        expect(await claimAppForDeletion(tx as unknown as Db, appId)).toBe(true)
        restart = withRoutingDeployLease(db, appId, liveId, async () => { ran = true })
        await new Promise((resolve) => setTimeout(resolve, 100))
        expect(ran).toBe(false)
        // The operation waits on the row with the lease lock held: no deadlock.
        expect(await claimAppForDeletion(tx as unknown as Db, appId)).toBe(true)
      })
      expect(await restart).toBeNull()
      expect(ran).toBe(false)
    } finally {
      await restart
      await db.update(apps).set({ status: "created" }).where(eq(apps.id, appId))
      await db.delete(builds).where(eq(builds.id, liveId))
    }
  })

  it("keeps an app in deletion while its workloads stop", async () => {
    try {
      for (const [before, after] of [["deleting", "deleting"], ["running", "stopped"]] as const) {
        await db.update(apps).set({ status: before }).where(eq(apps.id, appId))
        await db.update(apps).set({ status: stoppedUnlessDeleting }).where(eq(apps.id, appId))
        const [app] = await db.select({ status: apps.status }).from(apps).where(eq(apps.id, appId))
        expect(app?.status).toBe(after)
      }
    } finally {
      await db.update(apps).set({ status: "created" }).where(eq(apps.id, appId))
    }
  })

  it("reclaims an expired lease and fences the stale owner", async () => {
    await db.update(builds)
      .set({ status: "pending", finished_at: null, error_message: null })
      .where(eq(builds.id, build1))
    let checkStale!: () => void
    const checkGate = new Promise<void>((resolve) => {
      checkStale = resolve
    })
    const stale = withAppDeployLease(
      db,
      appId,
      build1,
      async () => {
        await checkGate
        let cleaned = false
        await expect(
          runOwnedDeployReconciliation(async () => {
            cleaned = true
          })
        ).resolves.toBe(false)
        expect(cleaned).toBe(false)
        await fenceDeploySideEffect()
      },
      { purpose: "deploy", token: "stale", leaseMs: 25, heartbeatMs: 60_000 }
    )
    await new Promise((resolve) => setTimeout(resolve, 50))
    let releaseSuccessor!: () => void
    const successorGate = new Promise<void>((resolve) => {
      releaseSuccessor = resolve
    })
    await db.update(builds).set({ status: "pending" }).where(eq(builds.id, build2))
    const successor = withAppDeployLease(
      db,
      appId,
      build2,
      () => successorGate,
      {
        purpose: "deploy",
        token: "successor",
      }
    )
    await new Promise((resolve) => setTimeout(resolve, 20))
    checkStale()
    await expect(stale).rejects.toBeInstanceOf(DeployLeaseLostError)
    releaseSuccessor()
    await successor
  })

  it("observes persisted cancellation at the next fence", async () => {
    await db
      .update(builds)
      .set({ status: "running", cancel_requested_at: null })
      .where(eq(builds.id, build1))
    await expect(
      withAppDeployLease(
        db,
        appId,
        build1,
        async () => {
          const cancelled = await requestBuildCancellation(db, {
            buildId: build1,
            appId,
            requestedByUserId: userId,
            reason: "integration cancellation",
          })
          expect(cancelled?.cancel_requested_at).toBeInstanceOf(Date)
          await fenceDeploySideEffect()
        },
        { purpose: "deploy", token: "cancelled-worker" }
      )
    ).rejects.toBeInstanceOf(DeployCancelledError)
  })
})
