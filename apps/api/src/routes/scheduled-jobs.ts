// SPDX-License-Identifier: AGPL-3.0-only
import { Hono, type Context } from "hono"
import { z } from "zod"
import { and, eq, inArray, isNotNull } from "drizzle-orm"
import {
  ScheduledJobCreateSchema,
  ScheduledJobUpdateSchema,
  ListScheduledJobsResponseSchema,
  GetScheduledJobResponseSchema,
  ListScheduledJobRunsResponseSchema,
  ScheduledJobRunSchema,
} from "@ploydok/shared"
import {
  createScheduledJob,
  getScheduledJob,
  listJobsByOrg,
  updateScheduledJob,
  deleteScheduledJob,
  listRecentJobRuns,
  listRecentRunsByJob,
  listJobRunSummaries,
  getScheduledJobRun,
  getScheduledJobStats,
} from "@ploydok/db/queries"
import { apps, memberships, projects, type Db } from "@ploydok/db"
import type { AuthUser } from "../auth/middleware"
import { requireScope } from "../auth/require-scope"
import { childLogger } from "../logger"
import { getSharedAgent } from "../debug/singletons"
import { nextOccurrences } from "../services/cron-schedule"
import {
  startScheduledJobRun,
  ScheduledJobAlreadyRunningError,
} from "../worker/jobs/scheduled-jobs-runner"

const log = childLogger("scheduled-jobs.routes")

type AppEnv = { Variables: { user?: AuthUser } }
type ScheduledJobsRouterOptions = {
  agent?: ReturnType<typeof getSharedAgent>
  startJobRun?: typeof startScheduledJobRun
}

function getUser(c: { get: (k: string) => unknown }): AuthUser {
  return c.get("user") as AuthUser
}

async function verifyOrgOwnership(
  db: Db,
  orgId: string,
  userId: string
): Promise<boolean> {
  const membership = await db
    .select()
    .from(memberships)
    .where(
      and(
        eq(memberships.org_id, orgId),
        eq(memberships.user_id, userId),
        inArray(memberships.role, ["owner", "admin"]),
        isNotNull(memberships.accepted_at)
      )
    )
    .limit(1)

  return membership.length > 0
}

async function findAppInOrg(
  db: Db,
  orgId: string,
  appId: string
): Promise<{ id: string } | null> {
  const rows = await db
    .select({ id: apps.id })
    .from(apps)
    .where(and(eq(apps.id, appId), eq(apps.project_id, orgId)))
    .limit(1)

  return rows[0] ?? null
}

async function validateJobConfig(
  db: Db,
  orgId: string,
  input: {
    kind: "app_exec" | "container_run"
    app_id?: string | null | undefined
    image?: string | null | undefined
    command?: string[] | null | undefined
  }
): Promise<string | null> {
  if (!input.command || input.command.length === 0) {
    return "command is required"
  }
  if (input.kind === "app_exec" && !input.app_id) {
    return "app_id is required for app_exec"
  }
  if (input.kind === "container_run" && !input.image && !input.app_id) {
    return "image or app_id is required for container_run"
  }
  if (input.app_id) {
    const app = await findAppInOrg(db, orgId, input.app_id)
    if (!app) return "app_id must belong to the organization"
  }
  return null
}

const RECENT_RUNS_PER_JOB = 20
const RunsLimitSchema = z.coerce.number().int().min(1).max(100).default(50)
const PreviewQuerySchema = ScheduledJobCreateSchema.pick({
  schedule_cron: true,
  timezone: true,
})

export function createScheduledJobsRouter(
  db: Db,
  opts: ScheduledJobsRouterOptions = {}
) {
  const router = new Hono<AppEnv>()
  const agent = opts.agent ?? getSharedAgent()
  const startJobRun = opts.startJobRun ?? startScheduledJobRun

  /** The organization when the user owns it, else the error response. */
  async function loadOwnedOrg(
    c: Context<AppEnv>
  ): Promise<{ id: string } | Response> {
    const user = getUser(c)
    if (!user) return c.json({ error: "Unauthorized" }, 401)
    const [org] = await db
      .select()
      .from(projects)
      .where(eq(projects.slug, c.req.param("orgSlug") ?? ""))
      .limit(1)
    if (!org) return c.json({ error: "Organization not found" }, 404)
    const hasAccess = await verifyOrgOwnership(db, org.id, user.id)
    if (!hasAccess) return c.json({ error: "Forbidden" }, 403)
    return org
  }

  router.get("/", requireScope("admin:*"), async (c) => {
    const user = getUser(c)
    if (!user) return c.json({ error: "Unauthorized" }, 401)

    const orgSlug = c.req.param("orgSlug") ?? ""
    const org = await db
      .select()
      .from(projects)
      .where(eq(projects.slug, orgSlug))
      .limit(1)

    if (org.length === 0) {
      return c.json({ error: "Organization not found" }, 404)
    }

    const orgRow = org[0]!
    const hasAccess = await verifyOrgOwnership(db, orgRow.id, user.id)
    if (!hasAccess) return c.json({ error: "Forbidden" }, 403)

    const jobs = await listJobsByOrg(db, orgRow.id)
    const recentRuns = await listRecentRunsByJob(
      db,
      jobs.map((job) => job.id),
      RECENT_RUNS_PER_JOB
    )

    return c.json(
      ListScheduledJobsResponseSchema.parse({
        jobs: jobs.map((job) => ({
          ...job,
          last_run_at: job.last_run_at || null,
          last_run_status: job.last_run_status || null,
          next_run_at: job.next_run_at || null,
          recent_runs: recentRuns.get(job.id) ?? [],
        })),
      })
    )
  })

  // Registered before "/:id", which would match this path.
  router.get("/preview", requireScope("admin:*"), async (c) => {
    const access = await loadOwnedOrg(c)
    if (access instanceof Response) return access
    const parsed = PreviewQuerySchema.safeParse(c.req.query())
    if (!parsed.success) {
      return c.json(
        { error: "Validation failed", issues: parsed.error.issues },
        400
      )
    }
    const { schedule_cron, timezone } = parsed.data
    try {
      const next = nextOccurrences(schedule_cron, timezone, new Date(), 5)
      return c.json({ next })
    } catch (err) {
      return c.json(
        { error: "Invalid cron expression", details: String(err) },
        400
      )
    }
  })

  router.get("/:id/runs", requireScope("admin:*"), async (c) => {
    const access = await loadOwnedOrg(c)
    if (access instanceof Response) return access
    const job = await getScheduledJob(db, c.req.param("id"))
    if (!job || job.org_id !== access.id) {
      return c.json({ error: "Job not found" }, 404)
    }
    const limit = RunsLimitSchema.safeParse(c.req.query("limit"))
    if (!limit.success) return c.json({ error: "Invalid limit" }, 400)
    const [runs, stats] = await Promise.all([
      listJobRunSummaries(db, job.id, limit.data),
      getScheduledJobStats(db, job.id),
    ])
    return c.json(ListScheduledJobRunsResponseSchema.parse({ runs, stats }))
  })

  router.get("/:id/runs/:runId", requireScope("admin:*"), async (c) => {
    const access = await loadOwnedOrg(c)
    if (access instanceof Response) return access
    const job = await getScheduledJob(db, c.req.param("id"))
    if (!job || job.org_id !== access.id) {
      return c.json({ error: "Job not found" }, 404)
    }
    const run = await getScheduledJobRun(db, c.req.param("runId"))
    if (!run || run.job_id !== job.id) {
      return c.json({ error: "Run not found" }, 404)
    }
    return c.json(ScheduledJobRunSchema.parse(run))
  })

  router.get("/:id", requireScope("admin:*"), async (c) => {
    const user = getUser(c)
    if (!user) return c.json({ error: "Unauthorized" }, 401)

    const orgSlug = c.req.param("orgSlug") ?? ""
    const jobId = c.req.param("id")

    const org = await db
      .select()
      .from(projects)
      .where(eq(projects.slug, orgSlug))
      .limit(1)

    if (org.length === 0) {
      return c.json({ error: "Organization not found" }, 404)
    }

    const orgRow = org[0]!
    const hasAccess = await verifyOrgOwnership(db, orgRow.id, user.id)
    if (!hasAccess) return c.json({ error: "Forbidden" }, 403)

    const job = await getScheduledJob(db, jobId)
    if (!job || job.org_id !== orgRow.id) {
      return c.json({ error: "Job not found" }, 404)
    }

    // `runs=0` skips the captured logs, up to 64 KB per run.
    const recentRuns =
      c.req.query("runs") === "0" ? [] : await listRecentJobRuns(db, jobId, 20)

    return c.json(
      GetScheduledJobResponseSchema.parse({
        job: {
          ...job,
          last_run_at: job.last_run_at || null,
          last_run_status: job.last_run_status || null,
          next_run_at: job.next_run_at || null,
          env: (job.env as Record<string, string>) || {},
        },
        recentRuns: recentRuns.map((run) => ({
          ...run,
          finished_at: run.finished_at || null,
          exit_code: run.exit_code ?? null,
          output: run.output || null,
          error: run.error || null,
        })),
      })
    )
  })

  router.post("/", requireScope("admin:*"), async (c) => {
    const user = getUser(c)
    if (!user) return c.json({ error: "Unauthorized" }, 401)

    const orgSlug = c.req.param("orgSlug") ?? ""
    const body = await c.req.json()

    const org = await db
      .select()
      .from(projects)
      .where(eq(projects.slug, orgSlug))
      .limit(1)

    if (org.length === 0) {
      return c.json({ error: "Organization not found" }, 404)
    }

    const orgRow = org[0]!
    const hasAccess = await verifyOrgOwnership(db, orgRow.id, user.id)
    if (!hasAccess) return c.json({ error: "Forbidden" }, 403)

    try {
      const validated = ScheduledJobCreateSchema.parse(body)
      const configError = await validateJobConfig(db, orgRow.id, validated)
      if (configError) {
        return c.json({ error: "Validation failed", details: configError }, 400)
      }

      try {
        const [nextRun] = nextOccurrences(
          validated.schedule_cron,
          validated.timezone,
          new Date(),
          1
        )

        const job = await createScheduledJob(db, {
          org_id: orgRow.id,
          name: validated.name,
          schedule_cron: validated.schedule_cron,
          kind: validated.kind,
          app_id: validated.app_id || null,
          image: validated.image || null,
          command: validated.command || null,
          env: validated.env || {},
          timeout_seconds: validated.timeout_seconds,
          timezone: validated.timezone,
          grace_seconds: validated.grace_seconds,
          failure_threshold: validated.failure_threshold,
          recovery_threshold: validated.recovery_threshold,
          enabled: validated.enabled,
          next_run_at: nextRun ?? null,
          last_run_at: null,
          last_run_status: null,
        })

        return c.json(job, 201)
      } catch (cronError) {
        return c.json(
          { error: "Invalid cron expression", details: String(cronError) },
          400
        )
      }
    } catch (validationError) {
      if (validationError instanceof z.ZodError) {
        return c.json(
          { error: "Validation failed", issues: validationError.issues },
          400
        )
      }
      return c.json({ error: "Invalid request" }, 400)
    }
  })

  router.patch("/:id", requireScope("admin:*"), async (c) => {
    const user = getUser(c)
    if (!user) return c.json({ error: "Unauthorized" }, 401)

    const orgSlug = c.req.param("orgSlug") ?? ""
    const jobId = c.req.param("id")
    const body = await c.req.json()

    const org = await db
      .select()
      .from(projects)
      .where(eq(projects.slug, orgSlug))
      .limit(1)

    if (org.length === 0) {
      return c.json({ error: "Organization not found" }, 404)
    }

    const orgRow = org[0]!
    const hasAccess = await verifyOrgOwnership(db, orgRow.id, user.id)
    if (!hasAccess) return c.json({ error: "Forbidden" }, 403)

    const job = await getScheduledJob(db, jobId)
    if (!job || job.org_id !== orgRow.id) {
      return c.json({ error: "Job not found" }, 404)
    }

    try {
      const validated = ScheduledJobUpdateSchema.parse(body)
      const configError = await validateJobConfig(db, orgRow.id, {
        kind: validated.kind ?? job.kind,
        app_id: validated.app_id ?? job.app_id,
        image: validated.image ?? job.image,
        command: validated.command ?? job.command,
      })
      if (configError) {
        return c.json({ error: "Validation failed", details: configError }, 400)
      }

      let nextRunAt = job.next_run_at
      const resumed = validated.enabled === true && !job.enabled
      const paused = validated.enabled === false && job.enabled
      // Resuming replans too: a date passed during the pause is not overdue.
      if (validated.schedule_cron || validated.timezone || resumed) {
        try {
          nextRunAt =
            nextOccurrences(
              validated.schedule_cron ?? job.schedule_cron,
              validated.timezone ?? job.timezone,
              new Date(),
              1
            )[0] ?? null
        } catch (cronError) {
          return c.json(
            { error: "Invalid cron expression", details: String(cronError) },
            400
          )
        }
      }

      const patch: Record<string, unknown> = {
        env: (validated.env || job.env) as Record<string, string>,
        next_run_at: nextRunAt,
      }
      if (validated.name !== undefined) patch.name = validated.name
      if (validated.schedule_cron !== undefined) {
        patch.schedule_cron = validated.schedule_cron
      }
      if (validated.kind !== undefined) patch.kind = validated.kind
      if (validated.app_id !== undefined) patch.app_id = validated.app_id
      if (validated.image !== undefined) patch.image = validated.image
      if (validated.command !== undefined) patch.command = validated.command
      if (validated.timeout_seconds !== undefined) {
        patch.timeout_seconds = validated.timeout_seconds
      }
      if (validated.timezone !== undefined) patch.timezone = validated.timezone
      if (validated.grace_seconds !== undefined) {
        patch.grace_seconds = validated.grace_seconds
      }
      if (validated.failure_threshold !== undefined) {
        patch.failure_threshold = validated.failure_threshold
      }
      if (validated.recovery_threshold !== undefined) {
        patch.recovery_threshold = validated.recovery_threshold
      }
      if (validated.enabled !== undefined) patch.enabled = validated.enabled
      if (paused) {
        patch.incident_open = false
        patch.failure_streak = 0
        patch.success_streak = 0
      }

      const updated = await updateScheduledJob(db, jobId, patch as never)
      return c.json(updated)
    } catch (validationError) {
      if (validationError instanceof z.ZodError) {
        return c.json(
          { error: "Validation failed", issues: validationError.issues },
          400
        )
      }
      return c.json({ error: "Invalid request" }, 400)
    }
  })

  router.delete("/:id", requireScope("admin:*"), async (c) => {
    const user = getUser(c)
    if (!user) return c.json({ error: "Unauthorized" }, 401)

    const orgSlug = c.req.param("orgSlug") ?? ""
    const jobId = c.req.param("id")

    const org = await db
      .select()
      .from(projects)
      .where(eq(projects.slug, orgSlug))
      .limit(1)

    if (org.length === 0) {
      return c.json({ error: "Organization not found" }, 404)
    }

    const orgRow = org[0]!
    const hasAccess = await verifyOrgOwnership(db, orgRow.id, user.id)
    if (!hasAccess) return c.json({ error: "Forbidden" }, 403)

    const job = await getScheduledJob(db, jobId)
    if (!job || job.org_id !== orgRow.id) {
      return c.json({ error: "Job not found" }, 404)
    }

    await deleteScheduledJob(db, jobId)
    return c.json({ success: true })
  })

  router.post("/:id/run", requireScope("admin:*"), async (c) => {
    const user = getUser(c)
    if (!user) return c.json({ error: "Unauthorized" }, 401)

    const orgSlug = c.req.param("orgSlug") ?? ""
    const jobId = c.req.param("id")

    const org = await db
      .select()
      .from(projects)
      .where(eq(projects.slug, orgSlug))
      .limit(1)

    if (org.length === 0) {
      return c.json({ error: "Organization not found" }, 404)
    }

    const orgRow = org[0]!
    const hasAccess = await verifyOrgOwnership(db, orgRow.id, user.id)
    if (!hasAccess) return c.json({ error: "Forbidden" }, 403)

    const job = await getScheduledJob(db, jobId)
    if (!job || job.org_id !== orgRow.id) {
      return c.json({ error: "Job not found" }, 404)
    }

    try {
      const { run, completion } = await startJobRun(db, agent, jobId, {
        allowDisabled: true,
        source: "manual",
      })
      // A run can last hours: answer now, the client follows it in the history.
      completion.catch((err) =>
        log.error({ err, jobId }, "manual scheduled job run failed")
      )
      return c.json(run, 202)
    } catch (err) {
      if (err instanceof ScheduledJobAlreadyRunningError) {
        return c.json({ error: "Job is already running" }, 409)
      }
      log.error(
        { err, jobId, userId: user.id },
        "manual scheduled job run failed"
      )
      return c.json(
        {
          error: "Manual run failed",
          details: err instanceof Error ? err.message : String(err),
        },
        500
      )
    }
  })

  return router
}
