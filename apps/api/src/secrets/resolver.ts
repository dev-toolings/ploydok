// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq, or, sql } from "drizzle-orm"
import {
  application_projects,
  application_shared_variables as vars,
  apps,
  env_vars,
  secrets,
} from "@ploydok/db"
import { getProjectEnv } from "@ploydok/db/queries"
import type { Db } from "@ploydok/db"
import { decryptSecret } from "./crypto"
import { decryptEnvVarValue } from "./env-var-value"
import { FatalDeployError } from "../worker/errors"
import { normalizeLinkedDatabaseConnectionString } from "../databases/connection-strings"

/**
 * Decrypts one variable of a deployment. A value written with another master
 * key never becomes readable: name it and stop, instead of retrying the build
 * on an anonymous crypto error. A missing or invalid key still throws as is.
 */
async function decryptVariable(
  key: string,
  enc: Buffer,
  nonce: Buffer
): Promise<string> {
  try {
    return await decryptSecret(enc, nonce)
  } catch (err) {
    if (!(err instanceof Error) || err.name !== "OperationError") throw err
    throw new FatalDeployError(
      `Environment variable ${key} cannot be decrypted: it was saved with another MASTER_KEY. Enter its value again, or restore the previous key.`,
      err
    )
  }
}

/**
 * Read user-provided env vars from the legacy `env_vars` table.
 *
 * Historically only `secrets` fed the deploy pipeline; the `env_vars` table
 * was a UI-only surface. That asymmetry meant `PATCH /apps/:id/env` writes
 * never reached builds (silent no-op for users). We merge `env_vars` into
 * the resolver here so PATCH /env actually works end-to-end.
 *
 * Explicit user values override inherited and link-injected values.
 */
async function fetchEnvVars(
  db: Db,
  appId: string
): Promise<Record<string, string>> {
  try {
    const rows = await db
      .select({
        key: env_vars.key,
        value: env_vars.value,
        value_enc: env_vars.value_enc,
        value_nonce: env_vars.value_nonce,
      })
      .from(env_vars)
      .where(eq(env_vars.app_id, appId))
    const entries = await Promise.all(
      rows.map(
        async (row) =>
          [row.key, await decryptEnvVarValue(row, { fatal: true })] as const
      )
    )
    return Object.fromEntries(entries)
  } catch (err) {
    if (err instanceof FatalDeployError) throw err
    return {}
  }
}

/**
 * Legacy organization-wide settings retain their existing priority and
 * best-effort behavior. They are separate from application projects.
 */
async function fetchProjectEnv(
  db: Db,
  appId: string
): Promise<Record<string, string>> {
  try {
    const [appRow] = await db
      .select({ projectId: apps.project_id })
      .from(apps)
      .where(eq(apps.id, appId))
      .limit(1)
    if (!appRow?.projectId) return {}
    return await getProjectEnv(db, appRow.projectId, async (enc, nonce) =>
      decryptSecret(enc as Buffer, nonce as Buffer)
    )
  } catch {
    return {}
  }
}

// Shared defaults are available to normal deployments only. Preview builds
// and preview containers must never receive values from the parent app.
async function fetchApplicationDefaults(
  db: Db,
  appId: string,
  kind: "prod" | "preview"
): Promise<Record<string, string>> {
  if (kind === "preview") return {}
  const rows = await db
    .select({
      key: vars.key,
      scope: vars.scope,
      enc: vars.value_enc,
      nonce: vars.value_nonce,
    })
    .from(apps)
    .innerJoin(
      application_projects,
      and(
        eq(application_projects.org_id, apps.project_id),
        eq(application_projects.id, apps.application_project_id)
      )
    )
    .innerJoin(vars, eq(vars.application_project_id, application_projects.id))
    .where(
      and(
        eq(apps.id, appId),
        or(
          eq(vars.scope, "project"),
          sql`${vars.environment_id} IS NOT DISTINCT FROM ${apps.application_environment_id}`
        )
      )
    )
  const project: Record<string, string> = {}
  const environment: Record<string, string> = {}
  await Promise.all(
    rows.map(async (row) => {
      const target = row.scope === "project" ? project : environment
      target[row.key] = await decryptVariable(row.key, row.enc, row.nonce)
    })
  )
  return { ...project, ...environment }
}

/**
 * Build the env map to inject at runtime for a deploy.
 * Scope-specific secrets override shared secrets on key conflict.
 */
export async function buildEnvForDeploy(
  db: Db,
  appId: string,
  kind: "prod" | "preview",
  phase: "build" | "runtime" = "runtime"
): Promise<Record<string, string>> {
  const rows = await db
    .select()
    .from(secrets)
    .where(
      and(
        eq(secrets.app_id, appId),
        or(eq(secrets.scope, "shared"), eq(secrets.scope, kind)),
        or(eq(secrets.phase, phase), eq(secrets.phase, "both"))
      )
    )

  const [appEnv, userEnvVars] = await Promise.all([
    mergeScoped(rows),
    fetchEnvVars(db, appId),
  ])
  if (phase !== "runtime") return { ...appEnv, ...userEnvVars }
  return runtimeEnv(db, appId, kind, appEnv, userEnvVars)
}

// Keep all existing settings above the new defaults in both deploy paths.
async function runtimeEnv(
  db: Db,
  appId: string,
  kind: "prod" | "preview",
  appEnv: Record<string, string>,
  userEnvVars: Record<string, string>
): Promise<Record<string, string>> {
  const [defaults, workspace] = await Promise.all([
    fetchApplicationDefaults(db, appId, kind),
    fetchProjectEnv(db, appId),
  ])
  return { ...defaults, ...appEnv, ...workspace, ...userEnvVars }
}

/**
 * Fetch both build-phase and runtime-phase env maps in a single DB query.
 * Preferred over calling buildEnvForDeploy twice back-to-back.
 */
export async function buildEnvPairForDeploy(
  db: Db,
  appId: string,
  kind: "prod" | "preview"
): Promise<{ build: Record<string, string>; runtime: Record<string, string> }> {
  const rows = await db
    .select()
    .from(secrets)
    .where(
      and(
        eq(secrets.app_id, appId),
        or(eq(secrets.scope, "shared"), eq(secrets.scope, kind))
      )
    )

  const buildRows = rows.filter(
    (r) => r.phase === "build" || r.phase === "both"
  )
  const runtimeRows = rows.filter(
    (r) => r.phase === "runtime" || r.phase === "both"
  )

  const [buildSecrets, runtimeApp, userEnvVars] = await Promise.all([
    mergeScoped(buildRows),
    mergeScoped(runtimeRows),
    fetchEnvVars(db, appId),
  ])
  const build = { ...buildSecrets, ...userEnvVars }
  const runtime = await runtimeEnv(db, appId, kind, runtimeApp, userEnvVars)
  return { build, runtime }
}

async function mergeScoped(
  rows: Array<{
    scope: string
    key: string
    value_ciphertext: unknown
    nonce: unknown
    linked_database_id?: unknown
  }>
): Promise<Record<string, string>> {
  const shared: Record<string, string> = {}
  const scoped: Record<string, string> = {}

  await Promise.all(
    rows.map(async (row) => {
      const decrypted = await decryptVariable(
        row.key,
        row.value_ciphertext as Buffer,
        row.nonce as Buffer
      )
      const value =
        row.linked_database_id !== null && row.linked_database_id !== undefined
          ? normalizeLinkedDatabaseConnectionString(decrypted)
          : decrypted
      if (row.scope === "shared") {
        shared[row.key] = value
      } else {
        scoped[row.key] = value
      }
    })
  )

  return { ...shared, ...scoped }
}
