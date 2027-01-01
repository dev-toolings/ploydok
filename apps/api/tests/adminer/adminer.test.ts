// SPDX-License-Identifier: AGPL-3.0-only
import { beforeEach, describe, expect, mock, test } from "bun:test"
import { createDecipheriv, createHash } from "node:crypto"
import type { DatabaseRow, Db } from "@ploydok/db"

const SECRET = "s".repeat(64)
let installed: Array<Record<string, unknown>> = []
const listServicesForProject = mock(async (_db: unknown, projectId: string) =>
  installed.filter((service) => service.project_id === projectId)
)
const attach = mock(async (..._args: Array<unknown>) => ({}))

mock.module("@ploydok/db/queries", () => ({ listServicesForProject }))
mock.module("../../src/env", () => ({
  env: { PLOYDOK_PUBLIC_SCHEME: "https", PLOYDOK_PUBLIC_PORT: 443 },
}))
mock.module("../../src/databases/spawner", () => ({
  getConnectionString: async () =>
    "postgresql://ploydok:db-password@ploydok-db-1:5432/app",
}))
mock.module("../../src/services/projects", () => ({
  ensureProjectSwarmNetwork: async () => "workspace-network",
  ensureProjectDatabasesOnSwarmNetwork: attach,
}))
mock.module("../../src/services/service-secrets", () => ({
  revealServiceSecrets: async () => ({ "launch_secret:password:64": SECRET }),
}))
mock.module("../../src/debug/singletons", () => ({ getSharedAgent: () => ({}) }))

const { createAdminerSession } = await import("../../src/adminer/index")
const { ADMINER_SECRET_KEY, ADMINER_TEMPLATE_ID, adminerTemplateFiles } =
  await import("../../src/adminer/template")
const { prepareTemplateInstall } = await import("../../src/marketplace/template-toml")

const row = {
  id: "db-1",
  project_id: "workspace-a",
  kind: "postgres",
  management_mode: "managed",
  status: "running",
  host: "ploydok-db-1",
  port: 5432,
} as unknown as DatabaseRow
const service = {
  id: "svc-1",
  project_id: "workspace-a",
  template_id: ADMINER_TEMPLATE_ID,
  status: "running",
  domain: "adminer-x.apps.example.com",
}
const open = () => createAdminerSession({} as Db, row)

function unseal(token: string): Record<string, unknown> {
  const sealed = Buffer.from(token, "base64url")
  const decipher = createDecipheriv(
    "aes-256-gcm",
    createHash("sha256").update(SECRET).digest(),
    sealed.subarray(0, 12)
  )
  decipher.setAAD(Buffer.from("ploydok-adminer:v1"))
  decipher.setAuthTag(sealed.subarray(12, 28))
  return JSON.parse(
    Buffer.concat([
      decipher.update(sealed.subarray(28)),
      decipher.final(),
    ]).toString()
  )
}

describe("adminer session", () => {
  beforeEach(() => {
    installed = [service]
    attach.mockClear()
  })

  test("targets one database on the service domain for 30 minutes", async () => {
    const before = Math.floor(Date.now() / 1000)
    const launch = await open()

    expect(launch.url).toBe("https://adminer-x.apps.example.com")
    const { exp, ...target } = unseal(launch.token)
    expect(target).toEqual({
      driver: "pgsql",
      server: "ploydok-db-1:5432",
      database: "app",
      username: "ploydok",
    })
    expect(Number(exp) - before).toBeGreaterThanOrEqual(30 * 60)
    expect(Number(exp) - before).toBeLessThanOrEqual(30 * 60 + 5)
    expect(JSON.stringify(launch)).not.toContain("db-password")
    expect(attach.mock.calls[0]!.slice(1)).toEqual([
      "workspace-a",
      "workspace-network",
      {},
      "db-1",
    ])
  })

  test("reports a workspace where Adminer is not installed", async () => {
    installed = [{ ...service, template_id: "adminer" }]
    await expect(open()).rejects.toMatchObject({ code: "ADMINER_NOT_INSTALLED" })
  })

  test("never uses the Adminer of another workspace", async () => {
    installed = [{ ...service, project_id: "workspace-b" }]
    await expect(open()).rejects.toMatchObject({ code: "ADMINER_NOT_INSTALLED" })
    expect(attach).not.toHaveBeenCalled()
  })

  test("explains a stopped service and a missing domain", async () => {
    installed = [{ ...service, status: "stopped" }]
    await expect(open()).rejects.toMatchObject({ code: "ADMINER_NOT_RUNNING" })
    installed = [{ ...service, domain: null }]
    await expect(open()).rejects.toMatchObject({ code: "ADMINER_NO_DOMAIN" })
  })
})

test("the built-in template installs with its own secret and page", async () => {
  const prepared = prepareTemplateInstall({
    compose: adminerTemplateFiles.dockerCompose,
    templateToml: adminerTemplateFiles.templateToml,
    projectSlug: "adminer",
    domainBase: "apps.example.com",
  })
  const secret = prepared.generatedVars[ADMINER_SECRET_KEY]
  const compose = Bun.YAML.parse(prepared.composeResolved) as any
  const page = await Bun.file(new URL("../../src/adminer/index.php", import.meta.url)).text()

  expect(secret).toMatch(/^[a-z0-9]{64}$/)
  expect(compose.services.adminer.environment.PLOYDOK_ADMINER_SECRET).toBe(secret)
  // As the PHP router, the page also answers for /adminer.php.
  expect(compose.services.adminer.command.at(-1)).toBe("/var/www/html/index.php")
  expect(compose["x-ploydok-files"]["index.php"]).toBe(page)
  expect(prepared.runtimeMode).toBe("swarm")
  expect(prepared.domain).toEndWith("apps.example.com")
  expect(prepared.declaredEntrypoint).toEqual({
    serviceName: "adminer",
    port: 8080,
  })
})
