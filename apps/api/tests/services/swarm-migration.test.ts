// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it, mock } from "bun:test"
import type { Db } from "@ploydok/db"

class LifecycleError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message)
  }
}
const failures: Record<string, Error> = {
  never: new LifecycleError(409, "NO_SUCCESSFUL_BUILD", "never deployed"),
  busy: new LifecycleError(409, "APP_BUSY", "deploying"),
  broken: new Error("agent unavailable"),
}
mock.module("../../src/services/runtime-build.js", () => ({ recordOnlineReleases: async () => 1 }))
mock.module("../../src/worker/app-lifecycle.js", () => ({
  LifecycleError,
  restartRelease: async (_db: unknown, appId: string) => {
    if (failures[appId]) throw failures[appId]
  },
}))

it("moves Docker apps to Swarm and only asks for a retry that can succeed", async () => {
  const { migrateDockerAppsToSwarmOnBoot } = await import("../../src/services/swarm-migration")
  const db = {
    select: () => ({
      from: () => ({
        where: async () => ["ok", "never", "busy", "broken"].map((id) => ({ id })),
      }),
    }),
  } as unknown as Db
  expect(await migrateDockerAppsToSwarmOnBoot(db)).toEqual({
    attempted: 4,
    migrated: 1,
    skipped: 1,
    // One app whose release could not be recorded, two migrations.
    failed: 3,
  })
})
