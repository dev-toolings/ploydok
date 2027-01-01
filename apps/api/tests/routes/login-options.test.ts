// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, mock } from "bun:test"
import { Hono } from "hono"
import { passkeys, users, type Db } from "@ploydok/db"

mock.module("../../src/security/auth-rate-limit", () => ({
  allowLoginOptionsAttempt: async () => true,
  allowPasswordLoginAttempt: async () => true,
  clearPasswordLoginRateLimit: async () => {},
}))

const { createAuthRouter } = await import("../../src/routes/auth")

function makeDb(opts: {
  user?: { id: string } | null
  passkeyRows?: Array<{ credential_id: string; transports: string }>
}): Db {
  return {
    select: () => ({
      from: (table: unknown) => ({
        where: () => {
          const rows =
            table === users
              ? opts.user
                ? [opts.user]
                : []
              : table === passkeys
                ? (opts.passkeyRows ?? [])
                : []
          return {
            limit: async () => rows,
            then: (
              resolve: (value: unknown) => unknown,
              reject?: (reason: unknown) => unknown
            ) => Promise.resolve(rows).then(resolve, reject),
          }
        },
      }),
    }),
  } as unknown as Db
}

describe("GET /auth/login/options", () => {
  it("returns the same shape for unknown emails and passkey accounts", async () => {
    const unknownApp = new Hono()
    unknownApp.route("/", createAuthRouter(makeDb({ user: null })))
    const knownApp = new Hono()
    knownApp.route(
      "/",
      createAuthRouter(
        makeDb({
          user: { id: "user-1" },
          passkeyRows: [
            {
              credential_id: "cred-1",
              transports: JSON.stringify(["internal"]),
            },
          ],
        })
      )
    )

    const unknown = await unknownApp.request(
      "/auth/login/options?email=nobody@example.test"
    )
    const known = await knownApp.request(
      "/auth/login/options?email=known@example.test"
    )
    expect(unknown.status).toBe(200)
    expect(known.status).toBe(200)
    const unknownBody = (await unknown.json()) as {
      options: { challenge: string; allowCredentials?: unknown[] }
      _challengeKey: string
    }
    const knownBody = (await known.json()) as typeof unknownBody
    expect(unknownBody.options.challenge).toBeString()
    expect(knownBody.options.challenge).toBeString()
    expect(unknownBody.options.allowCredentials?.length).toBeGreaterThan(0)
    expect(knownBody.options.allowCredentials?.length).toBeGreaterThan(0)
    expect(unknownBody._challengeKey.startsWith("auth:anon:")).toBe(true)
    expect(knownBody._challengeKey.startsWith("auth:anon:")).toBe(true)
    expect(unknownBody._challengeKey).not.toContain("user-1")
    expect(knownBody._challengeKey).not.toContain("user-1")
  })
})
