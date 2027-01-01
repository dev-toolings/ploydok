// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, mock } from "bun:test"
import * as database from "@ploydok/db"
import { ACCESS_COOKIE, signAccessToken } from "../../src/auth/jwt"

const session = {
  id: "session-1",
  user_id: "owner",
  revoked_at: null as Date | null,
  expires_at: new Date(Date.now() + 60_000),
}
const sessionQuery = {
  from: () => sessionQuery,
  innerJoin: () => sessionQuery,
  where: () => sessionQuery,
  limit: async () => [session],
}
mock.module("@ploydok/db", () => ({
  ...database,
  createDb: () => ({
    select: () => ({
      from: (table: unknown) =>
        table === database.sessions ? sessionQuery : sessionQuery,
    }),
  }),
}))

const { getUserIdFromRequest, wsExecRouter } =
  await import("../../src/routes/apps-exec")

describe("exec websocket session checks", () => {
  it("returns the user id for an active session", async () => {
    session.revoked_at = null
    const token = await signAccessToken({
      userId: "owner",
      email: "owner@example.test",
      sessionId: "session-1",
    })
    const req = new Request("http://localhost/ws/apps/app-1/exec", {
      headers: { cookie: `${ACCESS_COOKIE}=${token}` },
    })
    expect(await getUserIdFromRequest(req)).toBe("owner")
  })

  it("rejects a revoked session with 401 before upgrade", async () => {
    session.revoked_at = new Date()
    const token = await signAccessToken({
      userId: "owner",
      email: "owner@example.test",
      sessionId: "session-1",
    })
    expect(
      await getUserIdFromRequest(
        new Request("http://localhost/ws/apps/app-1/exec", {
          headers: { cookie: `${ACCESS_COOKIE}=${token}` },
        })
      )
    ).toBeNull()

    const res = await wsExecRouter.fetch(
      new Request("http://localhost/apps/app-1/exec", {
        headers: {
          upgrade: "websocket",
          cookie: `${ACCESS_COOKIE}=${token}`,
        },
      }),
      { server: { upgrade: () => false } }
    )
    expect(res.status).toBe(401)
    session.revoked_at = null
  })
})
