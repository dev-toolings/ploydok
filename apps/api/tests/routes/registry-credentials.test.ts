// SPDX-License-Identifier: AGPL-3.0-only
import { afterAll, beforeEach, expect, mock, test } from "bun:test"
import { Hono } from "hono"

const lookupMock = mock(async (hostname: string) => {
  if (hostname === "registry.example.test") {
    return [{ address: "1.1.1.1", family: 4 }]
  }
  throw new Error(`unmocked hostname: ${hostname}`)
})

mock.module("node:dns/promises", () => ({
  lookup: lookupMock,
}))

const seen: Array<string | null> = []
let accepted = "alice:stored"
const originalFetch = globalThis.fetch
globalThis.fetch = mock(
  async (_input: string | URL | Request, init?: RequestInit) => {
    const auth = new Headers(init?.headers).get("authorization")
    seen.push(auth)
    return auth === `Basic ${Buffer.from(accepted).toString("base64")}`
      ? new Response("{}")
      : new Response("", {
          status: 401,
          headers: { "www-authenticate": 'Basic realm="registry"' },
        })
  }
) as never
afterAll(() => {
  globalThis.fetch = originalFetch
})
const HOST = "registry.example.test"

let row: Record<string, unknown>
const update = mock(
  async (_db: unknown, _user: string, _id: string, _patch: object) => true
)
mock.module("@ploydok/db/queries", () => ({
  getRegistryCredential: async (_db: unknown, userId: string, id: string) =>
    userId === "user-1" && id === "cred-1" ? row : null,
  updateRegistryCredential: update,
  deleteRegistryCredential: mock(),
  insertRegistryCredential: mock(),
  listRegistryCredentials: mock(),
}))
mock.module("../../src/github/app-credentials", () => ({
  encryptField: async (value: string) => ({ enc: `enc:${value}`, nonce: "n" }),
  decryptField: async () => "stored",
}))

const { registryCredentialsRouter } =
  await import("../../src/routes/registry-credentials")
const app = new Hono<{ Variables: { user: { id: string } } }>()
app.use("*", async (c, next) => {
  c.set("user", { id: c.req.header("x-user") ?? "user-1" })
  await next()
})
app.route("/", registryCredentialsRouter)

const patch = (body: object) =>
  app.request("/cred-1", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })
const code = async (res: Response) =>
  ((await res.json()) as { error: { code: string } }).error.code

beforeEach(() => {
  seen.length = 0
  accepted = "alice:stored"
  update.mockClear()
  row = { username: "alice", registry_host: HOST, label: "Old" }
})

test("a new host requires the password again and never receives the stored one", async () => {
  row.registry_host = "other.example.test"
  const res = await patch({ registryHost: HOST })
  expect(res.status).toBe(400)
  expect(await code(res)).toBe("REGISTRY_PASSWORD_REQUIRED")
  expect(seen).toEqual([])
  expect(update).not.toHaveBeenCalled()
})

test("a rename works without contacting the registry", async () => {
  const res = await patch({
    label: "New",
    registryHost: HOST,
    username: "alice",
  })
  expect(await res.json()).toEqual({ id: "cred-1", verified: null })
  expect(seen).toEqual([])
  expect(update.mock.calls[0]?.[3]).toEqual({
    label: "New",
    registry_host: HOST,
    username: "alice",
  })
})

test("a new token is checked before it replaces the stored one", async () => {
  const refused = await patch({ password: "wrong" })
  expect(await code(refused)).toBe("REGISTRY_LOGIN_REJECTED")
  expect(update).not.toHaveBeenCalled()

  accepted = "alice:fresh"
  const saved = await patch({ password: "fresh" })
  expect(await saved.json()).toEqual({ id: "cred-1", verified: true })
  expect(update.mock.calls[0]?.[3]).toMatchObject({ password_enc: "enc:fresh" })
})

test("the test route checks the stored login, for its owner only", async () => {
  const run = (user: string) =>
    app.request("/cred-1/test", { method: "POST", headers: { "x-user": user } })
  expect(await (await run("user-1")).json()).toEqual({ result: "accepted" })
  accepted = "alice:rotated"
  expect(await (await run("user-1")).json()).toEqual({ result: "rejected" })
  expect((await run("user-2")).status).toBe(404)
})
