// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { ContainerSnapshot } from "@ploydok/agent-proto"
import type { Db } from "@ploydok/db"
import type { SQL } from "drizzle-orm"
import { PgDialect } from "drizzle-orm/pg-core"
import {
  createRunningBuildLookup,
  recordCurrentBuild,
  settledAppStatus,
} from "../../src/services/runtime-build"
import { DeployLeaseLostError } from "../../src/worker/app-deploy-lock"

type RunningBuild = NonNullable<
  Awaited<ReturnType<ReturnType<typeof createRunningBuildLookup>>>
>

const digest = (char: string) => `sha256:${char.repeat(64)}`

/** Answers each query with the next set of rows, and applies its limit. */
function fakeDb(...results: Array<Array<Partial<RunningBuild>>>): Db {
  return {
    select: () => {
      const rows = results.shift() ?? []
      const query = {
        from: () => query,
        innerJoin: () => query,
        where: () => query,
        orderBy: () => query,
        limit: async (n: number) => rows.slice(0, n),
        then: (resolve: (value: unknown) => unknown) => resolve(rows),
      }
      return query
    },
  } as unknown as Db
}

function build(id: string, extra: Partial<RunningBuild>): RunningBuild {
  return { id, image_tag: null, build_method: "docker", release: null, ...extra }
}

const swarmApp = {
  id: "app",
  container_id: null,
  runtime_mode: "swarm",
  swarm_service_name: "svc",
}
const serving = (...images: string[]) => ({
  listContainers: async () => ({
    containers: images.map((image, index) =>
      ContainerSnapshot.fromPartial({
        appId: "app",
        name: `svc.${index}.task`,
        status: "running",
        image,
      })
    ),
  }),
})

describe("createRunningBuildLookup", () => {
  it("returns the recorded build when a rollback shares the newest image", async () => {
    const image_tag = `nginx:latest@${digest("a")}`
    const older = build("older", { image_tag })
    const newer = build("newer", { image_tag })
    const running = await createRunningBuildLookup(
      fakeDb([older], [newer, older]),
      serving(image_tag)
    )(swarmApp)
    expect(running?.id).toBe("older")
  })

  it("infers the build of an app deployed before it was recorded", async () => {
    const rows = [build("new", { image_tag: "app:2" }), build("old", { image_tag: "app:1" })]
    const running = await createRunningBuildLookup(
      fakeDb([], rows, [rows[1]!]),
      serving("app:1")
    )(swarmApp)
    expect(running?.id).toBe("old")
  })

  it("matches the recorded build by id only, so a cancelled one is found", async () => {
    const conditions: SQL[] = []
    const db = fakeDb([build("cancelled", {})])
    const select = db.select.bind(db)
    db.select = ((fields: never) => {
      const query = select(fields) as unknown as Record<string, unknown>
      const record = (condition: SQL) => (conditions.push(condition), query)
      return Object.assign(query, {
        innerJoin: (_table: unknown, on: SQL) => record(on),
        where: record,
      })
    }) as never
    expect((await createRunningBuildLookup(db)(swarmApp))?.id).toBe("cancelled")
    const rendered = conditions.map((c) => new PgDialect().sqlToQuery(c).sql)
    expect(rendered).toEqual([
      '"builds"."id" = "apps"."current_build_id"',
      '"apps"."id" = $1',
    ])
  })
})

describe("recordCurrentBuild", () => {
  it("fails when the lease no longer lets it write", async () => {
    const db = {
      update: () => ({
        set: () => ({ where: () => ({ returning: async () => [] }) }),
      }),
    } as unknown as Db
    await expect(recordCurrentBuild(db, "app", "build")).rejects.toBeInstanceOf(
      DeployLeaseLostError
    )
  })
})

describe("settledAppStatus", () => {
  const app = { ...swarmApp, swarm_service_name: null }
  const previousRoot = Bun.env["PLOYDOK_STATIC_ROOT"]
  let root: string

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "ploydok-static-lookup-"))
    Bun.env["PLOYDOK_STATIC_ROOT"] = root
    await mkdir(path.join(root, "app", "sha-old"), { recursive: true })
    await symlink("sha-old", path.join(root, "app", "current"))
  })
  afterEach(async () => {
    if (previousRoot === undefined) delete Bun.env["PLOYDOK_STATIC_ROOT"]
    else Bun.env["PLOYDOK_STATIC_ROOT"] = previousRoot
    await rm(root, { recursive: true, force: true })
  })

  it("settles a queued redeploy on what is still online", async () => {
    const isStatic = [{ build_method: "static" as const }]
    expect(await settledAppStatus(fakeDb([], isStatic), app)).toBe("serving")
    expect(await settledAppStatus(fakeDb([], []), app)).toBe("failed")
    expect(
      await settledAppStatus(fakeDb([], [{ build_method: "docker" }]), swarmApp)
    ).toBe("running")
  })
})
