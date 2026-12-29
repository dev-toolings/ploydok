// SPDX-License-Identifier: AGPL-3.0-only
import { Hono } from "hono"
import type { Db } from "@ploydok/db"
import {
  CreateOrganizationBodySchema,
  DeleteOrganizationBodySchema,
  UpdateOrganizationBodySchema,
  ALL_SCOPES,
} from "@ploydok/shared"
import type { AuthUser } from "../auth/middleware"
import { requireSecondFactor } from "../auth/middleware"
import { requireRole } from "../auth/require-role"
import { requireAnyScope, requireScope } from "../auth/require-scope"
import {
  createOrganizationForUser,
  deleteOrganizationForUser,
  deletionPreviewForOwner,
  getDefaultOrganizationForUser,
  getOrganizationBySlugForUser,
  listOrganizationsForUser,
  renameOrganizationForUser,
} from "../services/organizations"

function getUser(c: { get: (key: string) => unknown }): AuthUser {
  return c.get("user") as AuthUser
}

export function createOrganizationsRouter(db: Db): Hono {
  const router = new Hono()

  router.post("/", requireScope("apps:write"), async (c) => {
    const body = await c.req.json().catch(() => null)
    const parsed = CreateOrganizationBodySchema.safeParse(body)
    if (!parsed.success) {
      return c.json(
        {
          error: {
            code: "VALIDATION_ERROR",
            message: "Invalid workspace payload",
          },
        },
        400
      )
    }

    const user = getUser(c)
    const organization = await createOrganizationForUser(
      db,
      user.id,
      parsed.data.name,
      user.display_name
    )
    return c.json({ organization }, 201)
  })

  router.get("/", requireAnyScope(ALL_SCOPES), async (c) => {
    const user = getUser(c)
    const organizations = await listOrganizationsForUser(
      db,
      user.id,
      user.display_name
    )
    return c.json({ organizations })
  })

  router.get("/default", requireAnyScope(ALL_SCOPES), async (c) => {
    const user = getUser(c)
    const organization = await getDefaultOrganizationForUser(
      db,
      user.id,
      user.display_name
    )
    return c.json({ organization })
  })

  router.get("/:slug", requireAnyScope(ALL_SCOPES), async (c) => {
    const user = getUser(c)
    const organization = await getOrganizationBySlugForUser(
      db,
      user.id,
      c.req.param("slug")
    )
    if (!organization) {
      return c.json(
        { error: { code: "NOT_FOUND", message: "Organization not found" } },
        404
      )
    }
    return c.json({ organization })
  })

  router.patch("/:slug", requireScope("admin:*"), requireRole(db, ["owner"]), async (c) => {
    const body = await c.req.json().catch(() => null)
    const parsed = UpdateOrganizationBodySchema.safeParse(body)
    if (!parsed.success) {
      return c.json(
        {
          error: {
            code: "VALIDATION_ERROR",
            message: "Invalid workspace payload",
          },
        },
        400
      )
    }

    const result = await renameOrganizationForUser(
      db,
      c.req.param("slug")!,
      parsed.data.name,
      parsed.data.reslug
    )
    if (!result.ok) {
      if (result.reason === "not_found") {
        return c.json(
          { error: { code: "NOT_FOUND", message: "Organization not found" } },
          404
        )
      }
      return c.json(
        {
          error: {
            code: "SLUG_CONFLICT",
            message: "Could not allocate a unique workspace URL",
          },
        },
        409
      )
    }
    return c.json({
      organization: result.organization,
      slug_changed: result.slug_changed,
      previous_slug: result.previous_slug,
      slug_frozen_reason: result.slug_frozen_reason,
    })
  })

  const owner = requireRole(db, ["owner"])
  const admin = requireScope("admin:*")
  router.get("/:slug/deletion-preview", admin, owner, async (c) => {
    c.header("Cache-Control", "private, no-store")
    const preview = await deletionPreviewForOwner(
      db,
      getUser(c).id,
      c.req.param("slug")!
    )
    if (!preview) {
      return c.json(
        { error: { code: "NOT_FOUND", message: "Workspace not found" } },
        404
      )
    }
    return c.json(preview)
  })

  router.delete("/:slug", admin, owner, async (c) => {
    const body = DeleteOrganizationBodySchema.safeParse(
      await c.req.json().catch(() => null)
    )
    if (!body.success) {
      return c.json(
        {
          error: {
            code: "CONFIRM_REQUIRED",
            message: "Review the inventory and confirm the workspace name",
          },
        },
        400
      )
    }

    const result = await deleteOrganizationForUser(
      db,
      getUser(c).id,
      c.req.param("slug")!,
      body.data,
      async () => !(await requireSecondFactor(db)(c, async () => {}))
    )
    if (result.ok) return c.body(null, 204)
    const errors = {
      not_found: [404, "NOT_FOUND", "Workspace not found"],
      forbidden: [403, "FORBIDDEN", "Owner role required"],
      second_factor: [
        403,
        "SECOND_FACTOR_REQUIRED",
        "A second factor is required",
      ],
      busy: [
        409,
        "ORGANIZATION_BUSY",
        "A resource operation is still in progress",
      ],
      changed: [
        409,
        "ORGANIZATION_CHANGED",
        "Review the updated workspace inventory",
      ],
      cleanup_failed: [
        502,
        "ORGANIZATION_CLEANUP_FAILED",
        "Workspace cleanup did not complete",
      ],
    } as const
    const [status, code, message] = errors[result.reason]
    return c.json({ error: { code, message } }, status)
  })

  return router
}
