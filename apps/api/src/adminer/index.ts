// SPDX-License-Identifier: AGPL-3.0-only
import { createCipheriv, createHash, randomBytes } from "node:crypto"
import type { DatabaseRow, Db, ServiceRow } from "@ploydok/db"
import { listServicesForProject } from "@ploydok/db/queries"
import { env } from "../env"
import { getConnectionString } from "../databases/spawner"
import { buildPublicOrigin } from "../domains/app-domain"
import {
  ensureProjectDatabasesOnSwarmNetwork,
  ensureProjectSwarmNetwork,
} from "../services/projects"
import { revealServiceSecrets } from "../services/service-secrets"
import { getSharedAgent } from "../debug/singletons"
import { ADMINER_SECRET_KEY, ADMINER_TEMPLATE_ID } from "./template"

const ADMINER_SESSION_TTL_SECONDS = 30 * 60
// Must match TOKEN_CONTEXT in index.php.
const TOKEN_CONTEXT = "ploydok-adminer:v1"
const SUPPORTED_SQL_KINDS = new Set(["postgres", "mysql", "mariadb"])

export interface AdminerTarget {
  driver: "pgsql" | "server"
  server: string
  database: string
  username: string
}

export interface AdminerLaunch extends AdminerTarget {
  /** Origin of the installed service. The token is posted to it, never linked. */
  url: string
  token: string
  expires_at: string
}

export type AdminerUnavailableCode =
  "ADMINER_NOT_INSTALLED" | "ADMINER_NOT_RUNNING" | "ADMINER_NO_DOMAIN"

export class AdminerUnavailableError extends Error {
  constructor(
    readonly code: AdminerUnavailableCode,
    message: string
  ) {
    super(message)
    this.name = "AdminerUnavailableError"
  }
}

function adminerDriverForKind(kind: string): AdminerTarget["driver"] | null {
  if (kind === "postgres") return "pgsql"
  if (kind === "mysql" || kind === "mariadb") return "server"
  return null
}

export function isAdminerSupportedDatabase(row: DatabaseRow): boolean {
  return row.management_mode === "managed" && SUPPORTED_SQL_KINDS.has(row.kind)
}

function parseSqlConnectionTarget(
  row: DatabaseRow,
  connectionString: string
): AdminerTarget {
  const driver = adminerDriverForKind(row.kind)
  if (!driver) {
    throw new Error(`Adminer is not supported for ${row.kind} databases`)
  }
  if (!row.host || !row.port) {
    throw new Error("Database internal endpoint is not available")
  }

  const url = new URL(connectionString)
  return {
    driver,
    server: `${row.host}:${row.port}`,
    database: decodeURIComponent(url.pathname.replace(/^\//, "")) || "app",
    username: decodeURIComponent(url.username),
  }
}

/** base64url(nonce[12] . tag[16] . ciphertext), opened by index.php. */
export function sealAdminerTarget(
  secret: string,
  target: AdminerTarget,
  expiresAt: Date
): string {
  const nonce = randomBytes(12)
  const cipher = createCipheriv(
    "aes-256-gcm",
    createHash("sha256").update(secret).digest(),
    nonce
  )
  cipher.setAAD(Buffer.from(TOKEN_CONTEXT))
  const body = Buffer.concat([
    cipher.update(
      JSON.stringify({ ...target, exp: Math.floor(expiresAt.getTime() / 1000) }),
      "utf8"
    ),
    cipher.final(),
  ])
  return Buffer.concat([nonce, cipher.getAuthTag(), body]).toString("base64url")
}

async function findAdminerService(
  db: Db,
  projectId: string
): Promise<ServiceRow & { domain: string }> {
  const installed = (await listServicesForProject(db, projectId)).filter(
    (service) =>
      service.template_id === ADMINER_TEMPLATE_ID &&
      service.status !== "deleting"
  )
  if (installed.length === 0) {
    throw new AdminerUnavailableError(
      "ADMINER_NOT_INSTALLED",
      "Adminer is not installed in this workspace"
    )
  }
  const running = installed.filter((service) => service.status === "running")
  if (running.length === 0) {
    throw new AdminerUnavailableError(
      "ADMINER_NOT_RUNNING",
      "The Adminer service is not running"
    )
  }
  const service = running.find((candidate) => candidate.domain)
  if (!service?.domain) {
    throw new AdminerUnavailableError(
      "ADMINER_NO_DOMAIN",
      "The Adminer service has no domain"
    )
  }
  return { ...service, domain: service.domain }
}

export async function createAdminerSession(
  db: Db,
  row: DatabaseRow
): Promise<AdminerLaunch> {
  const service = await findAdminerService(db, row.project_id)
  const secret = (await revealServiceSecrets(service))[ADMINER_SECRET_KEY]
  if (!secret) throw new Error("The Adminer service has no launch secret")

  // Services run on the Swarm network of the workspace. A database joins it
  // when an app is deployed, which may not have happened yet.
  const agent = getSharedAgent()
  const network = await ensureProjectSwarmNetwork(db, row.project_id, agent)
  await ensureProjectDatabasesOnSwarmNetwork(
    db,
    row.project_id,
    network,
    agent,
    row.id
  )

  const target = parseSqlConnectionTarget(row, await getConnectionString(row))
  const expiresAt = new Date(Date.now() + ADMINER_SESSION_TTL_SECONDS * 1000)
  return {
    ...target,
    url: buildPublicOrigin({
      scheme: env.PLOYDOK_PUBLIC_SCHEME,
      host: service.domain,
      port: env.PLOYDOK_PUBLIC_PORT,
    }),
    token: sealAdminerTarget(secret, target, expiresAt),
    expires_at: expiresAt.toISOString(),
  }
}
