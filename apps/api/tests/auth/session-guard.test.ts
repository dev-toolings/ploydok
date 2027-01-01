// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "bun:test"
import { sessions, type Db } from "@ploydok/db"
import { isActiveSession } from "../../src/auth/session-guard"

function makeDb(
  session: {
    id: string
    user_id: string
    revoked_at: Date | null
    expires_at: Date
  } | null
): Db {
  return {
    select: () => ({
      from: (table: unknown) => ({
        where: () => ({
          limit: async () => (table === sessions && session ? [session] : []),
        }),
      }),
    }),
  } as unknown as Db
}

describe("isActiveSession", () => {
  it("accepts a live session for the token subject", async () => {
    const db = makeDb({
      id: "s1",
      user_id: "u1",
      revoked_at: null,
      expires_at: new Date(Date.now() + 60_000),
    })
    expect(await isActiveSession(db, "u1", "s1")).toBe(true)
  })

  it("rejects a revoked session", async () => {
    const db = makeDb({
      id: "s1",
      user_id: "u1",
      revoked_at: new Date(),
      expires_at: new Date(Date.now() + 60_000),
    })
    expect(await isActiveSession(db, "u1", "s1")).toBe(false)
  })

  it("rejects an expired session", async () => {
    const db = makeDb({
      id: "s1",
      user_id: "u1",
      revoked_at: null,
      expires_at: new Date(Date.now() - 1_000),
    })
    expect(await isActiveSession(db, "u1", "s1")).toBe(false)
  })
})
