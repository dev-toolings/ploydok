// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq, exists } from "drizzle-orm"
import {
  application_environments,
  application_projects,
  type Db,
} from "@ploydok/db"

export async function belongsToOrganization(
  db: Db,
  organizationId: string,
  applicationProjectId?: string,
  applicationEnvironmentId?: string
): Promise<boolean> {
  if (!applicationProjectId) return !applicationEnvironmentId
  const [project] = await db
    .select({ id: application_projects.id })
    .from(application_projects)
    .where(
      and(
        eq(application_projects.org_id, organizationId),
        eq(application_projects.id, applicationProjectId),
        applicationEnvironmentId
          ? exists(
              db
                .select({ id: application_environments.id })
                .from(application_environments)
                .where(
                  and(
                    eq(application_environments.id, applicationEnvironmentId),
                    eq(
                      application_environments.application_project_id,
                      application_projects.id
                    )
                  )
                )
            )
          : undefined
      )
    )
    .limit(1)
  return Boolean(project)
}
