// SPDX-License-Identifier: AGPL-3.0-only
import { afterAll, describe, expect, it, mock, spyOn } from "bun:test"
import { Hono } from "hono"
import * as singletons from "../../src/debug/singletons"
import type { Db } from "@ploydok/db"
import type { AuthUser } from "../../src/auth/middleware"

let snapshots = 0
let replayGate: Promise<void> | undefined
let listener: ((entry: { kind: string; line: string }) => void) | undefined
mock.module("../../src/services/request-logs", () => ({
  runtimeLogSource: (value?: string) =>
    value === undefined || value === "app"
      ? "app"
      : ["requests", "all"].includes(value)
        ? value
        : null,
  getRequestLogs: () => ({
    replay: async () => {
      await replayGate
      return [{ kind: "request", line: "GET /previous" }]
    },
    subscribe: (appId: string, send: typeof listener) => {
      expect(appId).toBe("app-a")
      listener = send
      return () => {
        listener = undefined
      }
    },
    snapshot: async () => {
      snapshots++
      return [{ t: 1, kind: "request", line: "GET /menu 200 12 ms" }]
    },
  }),
}))
const { createAppsRouter } = await import("../../src/routes/apps")
afterAll(() => mock.restore())

function client(
  membership: "owner" | "member" | "foreign",
  authenticated = true
) {
  let query = 0
  const chain = {
    from: () => chain,
    innerJoin: () => chain,
    where: () => chain,
    limit: async () => {
      query++
      // getAppForUser allows members, getAppForOwner requires ownership.
      if (membership === "foreign" || (query > 1 && membership !== "owner"))
        return []
      return [{ app: { id: "app-a", container_id: null } }]
    },
  }
  const db = { select: () => chain } as unknown as Db
  const app = new Hono<{ Variables: { user: AuthUser } }>()
  app.use("*", async (c, next) => {
    if (authenticated)
      c.set("user", {
        id: "caller",
        email: "test@example.invalid",
        display_name: "Test",
        session_id: "test",
      })
    await next()
  })
  app.route("/apps", createAppsRouter(db))
  return app
}

describe("HTTP request log source authorization", () => {
  for (const source of ["requests", "all"]) {
    it(`${source} rejects foreign users and non-owner members before opening Caddy logs`, async () => {
      const before = snapshots
      for (const membership of ["foreign", "member"] as const) {
        const response = await client(membership).request(
          `/apps/app-a/runtime-logs?source=${source}`
        )
        expect(response.status).toBe(404)
      }
      expect(snapshots).toBe(before)
    })
  }
  it("allows an owner to read sanitized requests without an app container", async () => {
    const response = await client("owner").request(
      "/apps/app-a/runtime-logs?source=requests"
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      containerFound: true,
      lines: [{ kind: "request" }],
    })
  })
  it("rejects missing authentication and invalid sources without opening logs", async () => {
    const before = snapshots
    expect(
      (
        await client("owner", false).request(
          "/apps/app-a/runtime-logs?source=requests"
        )
      ).status
    ).toBe(401)
    expect(
      (await client("owner").request("/apps/app-a/runtime-logs?source=raw"))
        .status
    ).toBe(400)
    expect(snapshots).toBe(before)
  })
})

describe("runtime log SSE", () => {
  const path = "/apps/app-a/runtime-logs/stream"

  it("keeps a cold replay and the first live request together on reconnect", async () => {
    let release!: () => void
    replayGate = new Promise<void>((resolve) => {
      release = resolve
    })
    const response = await client("owner").request(path + "?source=requests")
    const reader = response.body!.getReader()
    const read = async () =>
      new TextDecoder().decode((await reader.read()).value)
    try {
      let opened = false
      const start = read().then((line) => {
        opened = true
        return line
      })
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(opened).toBe(false)
      release()
      expect(await start).toContain(": connected")
      expect(listener).toBeDefined()
      listener!({ kind: "request", line: "GET /during-handoff" })
      expect(await read()).toContain("GET /previous")
      expect(await read()).toContain("GET /during-handoff")
    } finally {
      release()
      replayGate = undefined
      await reader.cancel()
    }
    expect(listener).toBeUndefined()
  })

  it("checks source and ownership before opening either reader", async () => {
    expect((await client("owner", false).request(path)).status).toBe(401)
    expect((await client("owner").request(path + "?source=raw")).status).toBe(
      400
    )
    for (const source of ["app", "requests", "all"]) {
      for (const role of ["foreign", "member"] as const) {
        const response = await client(role).request(path + "?source=" + source)
        expect(response.status).toBe(404)
      }
    }
    expect(listener).toBeUndefined()
  })

  for (const source of ["app", "requests", "all"]) {
    it(`streams new ${source} entries after replay and stops on disconnect`, async () => {
      let stopped = false
      let emit: (line: string) => void
      const lines = new ReadableStream({
        start(controller) {
          emit = (line) => controller.enqueue({ line, stream: "stdout" })
          emit("running")
        },
        cancel() {
          stopped = true
        },
      })
      // Like the gRPC adapter, return() must release a pending next().
      const follow = mock(() => ({
        [Symbol.asyncIterator]() {
          const reader = lines.getReader()
          return { next: () => reader.read(), return: () => reader.cancel() }
        },
      }))
      using _agent = spyOn(singletons, "getSharedAgent").mockReturnValue({
        listContainers: async () => ({
          containers: [{ id: "replica", name: "web.2", appId: "app-a" }],
        }),
        containerLogs: follow,
      } as unknown as ReturnType<typeof singletons.getSharedAgent>)
      const response = await client("owner").request(
        `${path}?source=${source}&container=replica`
      )
      expect(response.headers.get("content-type")).toContain(
        "text/event-stream"
      )
      const reader = response.body!.getReader()
      const read = async () =>
        new TextDecoder().decode((await reader.read()).value)
      try {
        expect(await read()).toContain(": connected")
        if (source !== "requests") {
          expect(await read()).toContain("runtime.source")
        }
        if (source !== "app") expect(await read()).toContain("GET /previous")
        if (source !== "requests") {
          expect(await read()).toContain("running")
          expect(follow).toHaveBeenCalledWith(
            expect.objectContaining({ containerId: "replica", follow: true })
          )
        } else expect(follow).not.toHaveBeenCalled()
        if (source !== "app") {
          listener!({ kind: "request", line: "GET /refresh" })
          expect(await read()).toContain("GET /refresh")
        } else expect(listener).toBeUndefined()
        if (source !== "requests") {
          emit!("after refresh")
          expect(await read()).toContain("after refresh")
        }
      } finally {
        await reader.cancel()
      }
      expect(listener).toBeUndefined()
      expect(stopped).toBe(source !== "requests")
    })
  }
})
