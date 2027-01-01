// SPDX-License-Identifier: AGPL-3.0-only
import { application_shared_variables as vars, type Db } from "@ploydok/db"
import { hasRole } from "@ploydok/db/queries"
import { ProjectEnvVarSchema } from "@ploydok/shared"
import { and, eq, or, sql } from "drizzle-orm"
import { Hono, type Context, type MiddlewareHandler } from "hono"
import { nanoid } from "nanoid"
import { z } from "zod"
import { requireSecondFactor, type AuthUser } from "../auth/middleware"
import { requireScope } from "../auth/require-scope"
import { encryptSecret } from "../secrets/crypto"
import { belongsToOrganization } from "../services/application-projects"

const variable = z.object({
  key: ProjectEnvVarSchema.shape.key.max(128),
  scope: z.enum(["project", "environment"]),
})
const change = variable.extend({
  value: z
    .string()
    .max(16_384)
    .refine((value) => !value.includes("\0")),
})
type Env = {
  Variables: { user: AuthUser; projectId: string; environmentId: string | null }
}

function invalid(c: Context) {
  return c.json(
    {
      error: {
        code: "VALIDATION_ERROR",
        message: "Invalid application variable",
      },
    },
    400
  )
}

function missing(c: Context) {
  return c.json(
    {
      error: {
        code: "NOT_FOUND",
        message: "Project, environment or variable not found",
      },
    },
    404
  )
}

export function createApplicationVariablesRouter(db: Db) {
  const router = new Hono<Env>()
  const path = "/:id/variables"
  const sf = requireSecondFactor(db)
  const owner: MiddlewareHandler<Env> = async (c, next) => {
    const orgId = c.req.query("organizationId")
    const projectId = c.req.param("id")
    const environmentId = c.req.query("environmentId")
    if (!orgId || !projectId || environmentId === "") return invalid(c)
    if (!(await hasRole(db, orgId, c.get("user").id, ["owner", "admin"])))
      return c.json(
        { error: { code: "FORBIDDEN", message: "Insufficient permissions" } },
        403
      )
    if (!(await belongsToOrganization(db, orgId, projectId, environmentId)))
      return missing(c)
    c.set("projectId", projectId)
    c.set("environmentId", environmentId ?? null)
    return next()
  }

  router.get(path, requireScope("secrets:read"), owner, async (c) => {
    const variables = await db
      .select({ key: vars.key, scope: vars.scope, updatedAt: vars.updated_at })
      .from(vars)
      .where(
        and(
          eq(vars.application_project_id, c.get("projectId")),
          or(
            eq(vars.scope, "project"),
            sql`${vars.environment_id} IS NOT DISTINCT FROM ${c.get("environmentId")}`
          )
        )
      )
      .orderBy(vars.key, vars.scope)
    return c.json({ variables })
  })

  router.put(path, requireScope("secrets:write"), owner, sf, async (c) => {
    const input = change.safeParse(await c.req.json().catch(() => null))
    if (!input.success) return invalid(c)
    const { scope, key, value } = input.data
    const environmentId = scope === "project" ? null : c.get("environmentId")
    const { enc, nonce } = await encryptSecret(value)
    // The expression index also handles Production, whose environment ID is null.
    await db.execute(sql`
      INSERT INTO ${vars} (id, application_project_id, environment_id, scope, key, value_enc, value_nonce)
      VALUES (${nanoid()}, ${c.get("projectId")}, ${environmentId}, ${scope}, ${key}, ${enc}, ${nonce})
      ON CONFLICT (application_project_id, scope, coalesce(environment_id, ''), key)
      DO UPDATE SET value_enc = excluded.value_enc, value_nonce = excluded.value_nonce, updated_at = now()
    `)
    return c.json({ ok: true })
  })

  router.delete(path, requireScope("secrets:write"), owner, sf, async (c) => {
    const input = variable.safeParse(await c.req.json().catch(() => null))
    if (!input.success) return invalid(c)
    const { scope, key } = input.data
    const environmentId = scope === "project" ? null : c.get("environmentId")
    const [removed] = await db
      .delete(vars)
      .where(
        and(
          eq(vars.application_project_id, c.get("projectId")),
          eq(vars.scope, scope),
          eq(vars.key, key),
          sql`${vars.environment_id} IS NOT DISTINCT FROM ${environmentId}`
        )
      )
      .returning({ id: vars.id })
    if (!removed) return missing(c)
    return c.json({ ok: true })
  })

  return router
}
