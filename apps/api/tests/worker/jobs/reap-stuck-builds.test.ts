// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "bun:test"
import type { Db } from "@ploydok/db"
import { sql, type SQL } from "drizzle-orm"
import { PgDialect } from "drizzle-orm/pg-core"
import { reapStuckBuilds } from "../../../src/worker/jobs/reap-stuck-builds"

function queryResult<T>(rows: T[], onWhere: (condition: SQL) => void) {
  return {
    from() {
      return this
    },
    innerJoin() {
      return this
    },
    where(condition: SQL) {
      onWhere(condition)
      return this
    },
    orderBy() {
      return this
    },
    limit() {
      return Promise.resolve(rows)
    },
    then(resolve: (value: T[]) => void, reject: (reason: unknown) => void) {
      return Promise.resolve(rows).then(resolve, reject)
    },
  }
}

function fakeDb(selectRows: Array<Array<Record<string, unknown>>>) {
  const updates: Array<Record<string, unknown>> = []
  const conditions: SQL[] = []

  return {
    db: {
      select(fields?: Record<string, unknown>) {
        // The lease subquery is embedded in the candidate query, never run.
        const rows =
          fields && Object.keys(fields).join() === "app_id"
            ? []
            : (selectRows.shift() ?? [])
        return Object.assign(
          queryResult(rows, (condition) => conditions.push(condition)),
          { getSQL: () => sql`select 1 from app_deploy_leases where ${conditions[0]}` }
        )
      },
      update() {
        return {
          set(values: Record<string, unknown>) {
            updates.push(values)
            return {
              where() {
                return Promise.resolve()
              },
            }
          },
        }
      },
    } as unknown as Db,
    updates,
    remaining: () => selectRows.length,
    conditions,
  }
}

describe("reapStuckBuilds", () => {
  it("leaves pending build recovery to the queue-aware reconciler", async () => {
    const h = fakeDb([[], [{ id: "deferred-build", app_id: "app-1" }]])
    expect(await reapStuckBuilds(h.db)).toEqual({ reaped: [] })
    expect(h.remaining()).toBe(1)
    expect(h.updates).toEqual([])
  })

  it("spares a long build whose worker still renews its deploy lease", async () => {
    const h = fakeDb([[]])
    await reapStuckBuilds(h.db)
    const query = new PgDialect().sqlToQuery(h.conditions.at(-1)!)
    expect(query.sql).toMatch(
      /not exists.*app_deploy_leases.*"build_id" = "builds"\."id".*"lease_until" > /
    )
  })

  it("marks a building app failed when its last running build is reaped", async () => {
    const { db, updates } = fakeDb([
      [{ id: "build-1", app_id: "app-1", status: "running" }],
      [{ id: "build-1", app_id: "app-1", status: "cancelled" }],
      [],
      [{ status: "building", container_id: null }],
      [],
    ])

    const result = await reapStuckBuilds(db)

    expect(result.reaped).toEqual(["build-1"])
    expect(updates).toContainEqual(
      expect.objectContaining({ status: "cancelled" })
    )
    expect(updates).toContainEqual(
      expect.objectContaining({ status: "failed" })
    )
  })

  it("returns a building app to running when an existing container is still tracked", async () => {
    const { db, updates } = fakeDb([
      [{ id: "build-1", app_id: "app-1", status: "running" }],
      [{ id: "build-1", app_id: "app-1", status: "cancelled" }],
      [],
      [{ status: "building", container_id: "ploydok-app-app-1-green" }],
      [],
    ])

    await reapStuckBuilds(db)

    expect(updates).toContainEqual(
      expect.objectContaining({ status: "running" })
    )
  })

  it("does not change app status while another build is still active", async () => {
    const { db, updates } = fakeDb([
      [{ id: "build-1", app_id: "app-1", status: "running" }],
      [{ id: "build-1", app_id: "app-1", status: "cancelled" }],
      [{ id: "build-2" }],
      [],
    ])

    await reapStuckBuilds(db)

    expect(updates).toContainEqual(
      expect.objectContaining({ status: "cancelled" })
    )
    expect(updates).not.toContainEqual(
      expect.objectContaining({ status: "failed" })
    )
    expect(updates).not.toContainEqual(
      expect.objectContaining({ status: "running" })
    )
  })

  it("returns a crashed Swarm redeploy to running when its service is tracked", async () => {
    const { db, updates } = fakeDb([
      [{ id: "build-1", app_id: "app-1", status: "running" }],
      [{ id: "build-1", app_id: "app-1", status: "cancelled" }],
      [],
      [
        {
          status: "building",
          container_id: null,
          swarm_service_name: "ploydok-app-demo",
        },
      ],
      [],
    ])

    await reapStuckBuilds(db)

    expect(updates).toContainEqual(
      expect.objectContaining({ status: "running" })
    )
  })
})
