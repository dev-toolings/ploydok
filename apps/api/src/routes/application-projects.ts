// SPDX-License-Identifier: AGPL-3.0-only
import {
  application_projects,
  application_environments,
  application_shared_variables,
  apps,
  databases,
  services,
  type Db,
} from "@ploydok/db"
import { getMembership, hasRole } from "@ploydok/db/queries"
import { canManageRuntime, isOrgRole } from "@ploydok/shared"
import { and, eq, inArray, isNotNull } from "drizzle-orm"
import { Hono, type Context } from "hono"
import { nanoid } from "nanoid"
import { z } from "zod"
import { getSharedAgent } from "../debug/singletons"
import {
  listProjectResources,
  projectSnapshot,
} from "../services/project-overview"
import { projectDependencies } from "../services/project-dependencies"
import { belongsToOrganization } from "../services/application-projects"
import { createApplicationVariablesRouter } from "./application-variables"
import { readContainerSizes } from "./disk"
import type { ProjectOverview } from "@ploydok/shared"
import { requireSecondFactor, type AuthUser } from "../auth/middleware"
import { requireScope } from "../auth/require-scope"

const id = z.string().min(1)
const createBody = z.object({
  organizationId: id,
  name: z.string().trim().min(1).max(80),
})
const moveBody = z.object({
  organizationId: id,
  projectId: id.nullable(),
  environmentId: id.nullable().default(null),
  resources: z
    .array(z.object({ type: z.enum(["app", "database", "service"]), id }))
    .min(1),
})
const inventory = [
  ["app", apps],
  ["database", databases],
  ["service", services],
] as const

function invalid(c: Context) {
  return c.json(
    {
      error: {
        code: "VALIDATION_ERROR",
        message: "Invalid application project request",
      },
    },
    400
  )
}
function forbidden(c: Context) {
  return c.json(
    { error: { code: "FORBIDDEN", message: "Insufficient permissions" } },
    403
  )
}
function missing(c: Context) {
  return c.json(
    { error: { code: "NOT_FOUND", message: "Project or resource not found" } },
    404
  )
}

function projectInOrg(organizationId: string, projectId: string) {
  return and(
    eq(application_projects.org_id, organizationId),
    eq(application_projects.id, projectId)
  )
}

export function createApplicationProjectsRouter(db: Db) {
  const router = new Hono<{ Variables: { user: AuthUser } }>()
  const read = [
    requireScope("apps:read"),
    requireScope("databases:read"),
    requireScope("services:read"),
  ] as const
  const write = [
    requireScope("apps:write"),
    requireScope("databases:write"),
    requireScope("services:write"),
  ] as const

  async function access(organizationId: string, userId: string) {
    const membership = await getMembership(db, organizationId, userId)
    return membership?.accepted_at && isOrgRole(membership.role)
      ? membership.role
      : null
  }

  router.route("/", createApplicationVariablesRouter(db))

  const environment = application_environments
  const environmentName = z.string().trim().min(1).max(64)
  const environmentsFor = (orgId: string, projectId?: string) =>
    db
      .select({
        id: environment.id,
        name: environment.name,
        projectId: environment.application_project_id,
      })
      .from(environment)
      .innerJoin(
        application_projects,
        eq(environment.application_project_id, application_projects.id)
      )
      .where(
        and(
          eq(application_projects.org_id, orgId),
          projectId
            ? eq(environment.application_project_id, projectId)
            : undefined
        )
      )
      .orderBy(environment.name)
  const withEnvironments = (
    project: { id: string; name: string },
    all: Awaited<ReturnType<typeof environmentsFor>>
  ) => {
    const environments = all
      .filter((e) => e.projectId === project.id)
      .map(({ id, name }) => ({ id, name }))
    return environments.length ? { ...project, environments } : project
  }

  router.post("/:id/environments", ...write, async (c) => {
    const orgId = c.req.query("organizationId")
    const projectId = c.req.param("id")!
    const body = z
      .object({ name: environmentName })
      .safeParse(await c.req.json().catch(() => null))
    if (!orgId || !body.success) return invalid(c)
    if ((await access(orgId, c.get("user").id)) !== "owner") return forbidden(c)
    if (!(await belongsToOrganization(db, orgId, projectId))) return missing(c)
    const name = body.data.name
    const [created] =
      name.toLowerCase() === "production"
        ? []
        : await db
            .insert(environment)
            .values({ id: nanoid(), application_project_id: projectId, name })
            .onConflictDoNothing()
            .returning({ id: environment.id, name: environment.name })
    if (!created)
      return c.json(
        {
          error: {
            code: "ENVIRONMENT_NAME_TAKEN",
            message: "Environment name already in use",
          },
        },
        409
      )
    return c.json({ environment: created }, 201)
  })

  router.delete("/:id/environments/:environmentId", ...write, async (c) => {
    const orgId = c.req.query("organizationId")
    const projectId = c.req.param("id")!
    const environmentId = c.req.param("environmentId")!
    if (!orgId) return invalid(c)
    if ((await access(orgId, c.get("user").id)) !== "owner") return forbidden(c)
    if (!(await belongsToOrganization(db, orgId, projectId))) return missing(c)
    const result = await db.transaction(async (tx) => {
      const [row] = await tx
        .select({ id: environment.id })
        .from(environment)
        .where(
          and(
            eq(environment.id, environmentId),
            eq(environment.application_project_id, projectId)
          )
        )
        .for("update")
      if (!row) return "missing"
      for (const [, table] of inventory) {
        const [item] = await tx
          .select({ id: table.id })
          .from(table)
          .where(eq(table.application_environment_id, environmentId))
          .limit(1)
        if (item) return "occupied"
      }
      const [variable] = await tx
        .select({ id: application_shared_variables.id })
        .from(application_shared_variables)
        .where(eq(application_shared_variables.environment_id, environmentId))
        .limit(1)
      if (variable) return "occupied"
      await tx.delete(environment).where(eq(environment.id, environmentId))
      return "deleted"
    })
    if (result === "missing") return missing(c)
    if (result === "occupied")
      return c.json(
        {
          error: {
            code: "ENVIRONMENT_NOT_EMPTY",
            message: "Environment still has resources or variables",
          },
        },
        409
      )
    return c.json({ ok: true })
  })

  router.get(
    "/:id/dependencies",
    ...read,
    requireScope("secrets:read"),
    async (c) => {
      const orgId = c.req.query("organizationId")
      const projectId = c.req.param("id")!
      const envId = c.req.query("environmentId")
      if (!orgId || envId === "") return invalid(c)
      if ((await access(orgId, c.get("user").id)) !== "owner")
        return forbidden(c)
      if (!(await belongsToOrganization(db, orgId, projectId, envId)))
        return missing(c)
      const resources = await listProjectResources(
        db,
        orgId,
        projectId,
        true,
        envId ?? null
      )
      return c.json({ edges: await projectDependencies(db, resources) })
    }
  )

  router.get("/:id/overview", ...read, async (c) => {
    const orgId = c.req.query("organizationId")
    if (!orgId) return invalid(c)
    const role = await access(orgId, c.get("user").id)
    if (!role) return forbidden(c)
    const [project] = await db
      .select({ id: application_projects.id, name: application_projects.name })
      .from(application_projects)
      .where(projectInOrg(orgId, c.req.param("id")!))
      .limit(1)
    if (!project) return missing(c)
    const canManage = canManageRuntime(role)
    const environmentId = c.req.query("environmentId") ?? null
    const environments = await environmentsFor(orgId, project.id)
    if (
      environmentId !== null &&
      !environments.some((e) => e.id === environmentId)
    )
      return missing(c)
    const rows = await listProjectResources(
      db,
      orgId,
      project.id,
      canManage,
      environmentId
    )
    const monitor = canManage && rows.length > 0
    const runtime = monitor
      ? await getSharedAgent()
          .listContainers({ kindFilter: "" })
          .catch(() => null)
      : null
    const disk = runtime ? readContainerSizes() : null
    return c.json<ProjectOverview>({
      project: withEnvironments(project, environments),
      environmentId,
      canManage,
      ...projectSnapshot(rows, runtime?.containers ?? null, disk?.sizes),
      sampledAt: Date.now(),
      diskPending: disk?.pending ?? false,
      monitoringUnavailable: monitor && !runtime,
    })
  })

  router.get("/", ...read, async (c) => {
    const organizationId = c.req.query("organizationId")
    if (!organizationId) return invalid(c)
    const role = await access(organizationId, c.get("user").id)
    if (!role) return forbidden(c)
    const canManage = canManageRuntime(role)
    const [projects, environments, ...groups] = await Promise.all([
      db
        .select({
          id: application_projects.id,
          name: application_projects.name,
        })
        .from(application_projects)
        .where(eq(application_projects.org_id, organizationId))
        .orderBy(application_projects.name),
      environmentsFor(organizationId),
      ...inventory.map(async ([type, table]) => {
        // The service inventory is restricted to owners in /services.
        if (type === "service" && !canManage) return []
        const rows = await db
          .select({
            id: table.id,
            projectId: table.application_project_id,
            environmentId: table.application_environment_id,
          })
          .from(table)
          .where(
            and(
              eq(table.project_id, organizationId),
              isNotNull(table.application_project_id)
            )
          )
        return rows.map(({ environmentId, ...row }) => ({
          type,
          ...row,
          ...(environmentId && { environmentId }),
        }))
      }),
    ])
    return c.json({
      projects: projects.map((p) => withEnvironments(p, environments)),
      assignments: groups.flat(),
      canManage,
    })
  })

  router.post("/", ...write, async (c) => {
    const parsed = createBody.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return invalid(c)
    const { organizationId, name } = parsed.data
    if (
      !(await hasRole(db, organizationId, c.get("user").id, ["owner", "admin"]))
    )
      return forbidden(c)
    const [project] = await db
      .insert(application_projects)
      .values({ id: nanoid(), org_id: organizationId, name })
      .onConflictDoNothing()
      .returning({
        id: application_projects.id,
        name: application_projects.name,
      })
    if (!project) {
      return c.json(
        {
          error: {
            code: "PROJECT_NAME_TAKEN",
            message: "Project name already in use",
          },
        },
        409
      )
    }
    return c.json({ project }, 201)
  })

  router.delete("/:id", ...write, async (c) => {
    const organizationId = c.req.query("organizationId")
    if (!organizationId) return invalid(c)
    if (
      !(await hasRole(db, organizationId, c.get("user").id, ["owner", "admin"]))
    )
      return forbidden(c)
    const project = projectInOrg(organizationId, c.req.param("id")!)
    return db.transaction(async (tx) => {
      // The row lock blocks new variables: their foreign key needs a share of it.
      const [row] = await tx
        .select({ id: application_projects.id })
        .from(application_projects)
        .where(project)
        .for("update")
      if (!row) return missing(c)
      const [variable] = await tx
        .select({ id: application_shared_variables.id })
        .from(application_shared_variables)
        .where(eq(application_shared_variables.application_project_id, row.id))
        .limit(1)
      if (variable) {
        // The cascade destroys secrets: same guards as deleting one variable.
        for (const guard of [
          requireScope("secrets:write"),
          requireSecondFactor(tx as unknown as Db),
        ]) {
          const denied = await guard(c, async () => {})
          if (denied) return denied
        }
      }
      await tx.delete(application_projects).where(project)
      return c.json({ ok: true })
    })
  })

  router.post("/move", ...write, async (c) => {
    const parsed = moveBody.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return invalid(c)
    const { organizationId, projectId, environmentId, resources } = parsed.data
    if (environmentId && !projectId) return invalid(c)
    if (
      !(await hasRole(db, organizationId, c.get("user").id, ["owner", "admin"]))
    )
      return forbidden(c)

    const notFound = new Error("Missing project or resource")
    try {
      await db.transaction(async (tx) => {
        if (projectId !== null) {
          const [target] = await tx
            .select({ id: application_projects.id })
            .from(application_projects)
            .where(projectInOrg(organizationId, projectId))
            .for("key share")
          if (!target) throw notFound
          if (environmentId) {
            const [selected] = await tx
              .select({ id: environment.id })
              .from(environment)
              .where(
                and(
                  eq(environment.id, environmentId),
                  eq(environment.application_project_id, projectId)
                )
              )
              .for("key share")
            if (!selected) throw notFound
          }
        }
        for (const [type, table] of inventory) {
          const ids = [
            ...new Set(
              resources.filter((r) => r.type === type).map((r) => r.id)
            ),
          ]
          if (!ids.length) continue
          const moved = await tx
            .update(table)
            .set({
              application_project_id: projectId,
              application_environment_id: environmentId,
            })
            .where(
              and(eq(table.project_id, organizationId), inArray(table.id, ids))
            )
            .returning({ id: table.id })
          // A missing or foreign resource must roll back earlier updates too.
          if (moved.length !== ids.length) throw notFound
        }
      })
    } catch (error) {
      if (error === notFound) return missing(c)
      throw error
    }
    return c.json({ ok: true })
  })
  return router
}
