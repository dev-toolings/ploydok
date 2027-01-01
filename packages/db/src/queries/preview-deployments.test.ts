// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "bun:test"
import { PgDialect } from "drizzle-orm/pg-core"
import type { SQL } from "drizzle-orm"
import type { Db } from "../client"
import {
  listExpiredPreviews,
  refreshLivePreviewExpiries,
} from "./preview-deployments"

describe("preview deployment expiry queries", () => {
  it("lists expired pending, building, running, tearing_down, and failed rows", async () => {
    let where: SQL | undefined
    const fakeDb = {
      select: () => ({
        from: () => ({
          where: (cond: SQL) => {
            where = cond
            return Promise.resolve([])
          },
        }),
      }),
    } as unknown as Db

    await listExpiredPreviews(fakeDb)
    const query = new PgDialect().sqlToQuery(where as SQL)
    expect(query.sql).toContain('"preview_deployments"."expires_at"')
    expect(query.params).toEqual(
      expect.arrayContaining([
        "pending",
        "building",
        "running",
        "tearing_down",
        "failed",
      ])
    )
    expect(query.params).not.toContain("torn_down")
  })

  it("rewrites expires_at for every live preview of the app", async () => {
    let where: SQL | undefined
    let values: Record<string, unknown> | undefined
    const fakeDb = {
      update: () => ({
        set: (next: Record<string, unknown>) => {
          values = next
          return {
            where: (cond: SQL) => {
              where = cond
              return Promise.resolve()
            },
          }
        },
      }),
    } as unknown as Db

    const before = Date.now()
    await refreshLivePreviewExpiries(fakeDb, "app-1", 3)
    const query = new PgDialect().sqlToQuery(where as SQL)
    expect(query.params).toEqual(expect.arrayContaining(["app-1", "torn_down"]))
    expect(query.sql).toMatch(/"status" <>/)
    const expiresAt = values?.expires_at as Date
    expect(expiresAt.getTime()).toBeGreaterThanOrEqual(
      before + 3 * 24 * 60 * 60 * 1000
    )
  })
})
