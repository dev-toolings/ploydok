// SPDX-License-Identifier: AGPL-3.0-only
import { describe, it, expect, beforeEach } from "bun:test"
import { Hono } from "hono"
import { eq } from "drizzle-orm"
import { users, sessions } from "@ploydok/db"
import type { Db } from "@ploydok/db"
import { nanoid } from "nanoid"
import { createAuthRouter } from "../../src/routes/auth"
import { createSession } from "../../src/auth/sessions"
import { ACCESS_COOKIE, REFRESH_COOKIE } from "../../src/auth/jwt"
import { env } from "../../src/env"
import { makeTestDb, TEST_PG_URL } from "../helpers/db-helpers"

const skip = !TEST_PG_URL
if (skip)
  console.log("[routes/auth.test] PLOYDOK_TEST_PG_URL not set - skipping")

describe.skipIf(skip)("POST /auth/refresh", () => {
  let db: Db
  let app: Hono
  let userId: string

  beforeEach(async () => {
    const result = await makeTestDb()
    db = result.db
    app = new Hono()
    app.route("/", createAuthRouter(db))
    userId = `refresh-${nanoid(6)}`
    const now = new Date()
    await db
      .insert(users)
      .values({
        id: userId,
        email: `${userId}@test.local`,
        display_name: "Refresh User",
        created_at: now,
        updated_at: now,
        recovery_token_hash: null,
        recovery_expires_at: null,
      })
      .onConflictDoNothing()
  })

  async function requestRefresh(
    sessionId: string,
    refreshToken: string
  ): Promise<Response> {
    return app.request("/auth/refresh", {
      method: "POST",
      headers: {
        cookie: `${REFRESH_COOKIE}=${encodeURIComponent(`${sessionId}:${refreshToken}`)}`,
      },
    })
  }

  it("allows only one concurrent refresh and rejects the loser", async () => {
    const { sessionId, refreshToken } = await createSession(db, {
      userId,
      userAgent: "TestAgent",
      ip: "127.0.0.1",
    })

    const responses = await Promise.all([
      requestRefresh(sessionId, refreshToken),
      requestRefresh(sessionId, refreshToken),
    ])

    expect(responses.map((res) => res.status).sort()).toEqual([200, 409])
    const rows = await db
      .select()
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .limit(1)
    expect(rows[0]?.revoked_at).toBeNull()
  })

  it("revokes the session when an old refresh token is replayed", async () => {
    const { sessionId, refreshToken } = await createSession(db, {
      userId,
      userAgent: "TestAgent",
      ip: "127.0.0.1",
    })

    const first = await requestRefresh(sessionId, refreshToken)
    expect(first.status).toBe(200)

    await db
      .update(sessions)
      .set({ rotated_at: new Date(Date.now() - 11_000) })
      .where(eq(sessions.id, sessionId))

    const replay = await requestRefresh(sessionId, refreshToken)
    expect(replay.status).toBe(401)

    const rows = await db
      .select()
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .limit(1)
    expect(rows[0]?.revoked_at).toBeInstanceOf(Date)
  })
})

const LOOPBACK = { remoteAddress: "127.0.0.1" }
const NAVIGATION = { "sec-fetch-site": "none" }

describe("/auth/dev-login refusals", () => {
  // Chaque refus tombe avant la première requête SQL : aucune base requise.
  const app = new Hono()
  app.route("/", createAuthRouter({} as Db))

  it("refuses a peer that is not this machine, whatever its headers say", async () => {
    for (const bindings of [{ remoteAddress: "192.168.1.20" }, {}]) {
      const post = await app.request(
        "/auth/dev-login",
        {
          method: "POST",
          headers: { host: "localhost:3335", "x-forwarded-for": "127.0.0.1" },
        },
        bindings
      )
      expect(post.status).toBe(403)
      const get = await app.request(
        "/auth/dev-login",
        { headers: { host: "localhost:3335", ...NAVIGATION } },
        bindings
      )
      expect(get.status).toBe(403)
      expect(get.headers.get("set-cookie")).toBeNull()
    }
  })

  it("refuses a POST sent by a page of another site", async () => {
    const res = await app.request(
      "/auth/dev-login",
      { method: "POST", headers: { origin: "https://evil.example" } },
      LOOPBACK
    )
    expect(res.status).toBe(403)
  })

  it("refuses a GET that is not a direct navigation", async () => {
    for (const headers of [{ "sec-fetch-site": "cross-site" }, {}]) {
      const res = await app.request("/auth/dev-login", { headers }, LOOPBACK)
      expect(res.status).toBe(403)
      expect(res.headers.get("set-cookie")).toBeNull()
    }
  })
})

describe.skipIf(skip)("GET /auth/dev-login", () => {
  let db: Db
  let app: Hono
  let email: string

  beforeEach(async () => {
    const result = await makeTestDb()
    db = result.db
    app = new Hono()
    app.route("/", createAuthRouter(db))
    const userId = `devlogin-${nanoid(6)}`
    email = `${userId}@test.local`
    const now = new Date()
    await db.insert(users).values({
      id: userId,
      email,
      display_name: "Dev Login User",
      created_at: now,
      updated_at: now,
      recovery_token_hash: null,
      recovery_expires_at: null,
    })
  })

  function navigate(query: string): Response | Promise<Response> {
    return app.request(
      `/auth/dev-login?email=${encodeURIComponent(email)}${query}`,
      { headers: NAVIGATION },
      LOOPBACK
    )
  }

  it("opens a session and lands on the requested page of the web app", async () => {
    const res = await navigate("&next=/orgs/acme/apps?tab=logs")
    expect(res.status).toBe(302)
    expect(res.headers.get("location")).toBe(
      new URL("/orgs/acme/apps?tab=logs", env.WEB_ORIGIN).toString()
    )
    const cookies = res.headers.getSetCookie().join("\n")
    expect(cookies).toContain(`${ACCESS_COOKIE}=`)
    expect(cookies).toContain(`${REFRESH_COOKIE}=`)
  })

  it("never redirects outside the web app", async () => {
    for (const next of [
      "//evil.example/x",
      "/%5Cevil.example",
      "https://evil.example",
      "",
    ]) {
      const res = await navigate(`&next=${next}`)
      expect(res.headers.get("location")).toBe(
        new URL("/dashboard", env.WEB_ORIGIN).toString()
      )
    }
  })

  it("answers 404 for an unknown email instead of another account", async () => {
    const res = await app.request(
      "/auth/dev-login?email=nobody@test.local",
      { headers: NAVIGATION },
      LOOPBACK
    )
    expect(res.status).toBe(404)
    expect(res.headers.get("set-cookie")).toBeNull()
  })
})
