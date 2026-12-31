// SPDX-License-Identifier: AGPL-3.0-only
import { databases } from "@ploydok/db"
import type { DatabaseRow, Db } from "@ploydok/db"
import { eq } from "drizzle-orm"
import { GrpcStatus, isNotFound, toAgentError } from "../agent/errors"
import { getSharedAgent } from "../debug/singletons"
import { childLogger } from "../logger"
import { removeDatabasePublicProxy } from "./spawner"
import { templates } from "./templates/index"

const log = childLogger("databases.teardown")

const DATABASE_VOLUMES_ROOT = "/var/lib/ploydok/volumes"

/** True for an outdated agent and for any other refusal: see `isAgentTooOld`. */
export const DATABASE_AGENT_TOO_OLD =
  "The Ploydok agent refused to erase the data of this database, which an agent that is too old does. Update the agent, then try again. If it is up to date, its log gives the reason."

export class DatabaseAgentTooOldError extends Error {
  constructor(cause: unknown) {
    super(DATABASE_AGENT_TOO_OLD, { cause })
    this.name = "DatabaseAgentTooOldError"
  }
}

/**
 * An older agent does not know `database_id`: it finds no service id and
 * refuses the scope. The refusal of a current agent names the field.
 */
function isAgentTooOld(err: unknown): boolean {
  const { code, details } = toAgentError(err)
  return (
    code === GrpcStatus.UNIMPLEMENTED ||
    (code === GrpcStatus.PERMISSION_DENIED && !details.includes("database_id"))
  )
}

type ManagedDatabase = Pick<
  DatabaseRow,
  | "id"
  | "kind"
  | "container_id"
  | "volume_name"
  | "public_enabled"
  | "exposure_mode"
>

/**
 * Removes the container and the public proxy of a managed database, and returns
 * the step that erases its data folder. Any failure throws before data is lost.
 * Every step can be repeated, so the caller keeps the row until the end and the
 * deletion can be requested again. Backups are never touched.
 */
export async function removeDatabaseRuntime(
  db: Db,
  row: ManagedDatabase
): Promise<() => Promise<void>> {
  const agent = getSharedAgent()
  const containerId = row.container_id

  if (containerId) {
    let stopped = true
    try {
      await agent.containerStop({ containerId, timeoutSeconds: 10 })
    } catch (err) {
      stopped = isNotFound(toAgentError(err))
      // Docker can reject stop for an already stopped container. The removal
      // below is not forced, so it fails if the container still runs.
      if (!stopped)
        log.warn({ err, dbId: row.id, containerId }, "container stop warning")
    }
    if (stopped) {
      // If a later step fails, the row must not claim that it still runs.
      await db
        .update(databases)
        .set({ status: "failed", health_status: "unhealthy" })
        .where(eq(databases.id, row.id))
    }
    try {
      await agent.containerRemove({
        containerId,
        force: false,
        // Anonymous volumes of the image only. The data is a host folder.
        removeVolumes: true,
      })
    } catch (err) {
      if (!isNotFound(toAgentError(err))) throw err
    }
  }

  await removeDatabasePublicProxy(row)

  return async () => {
    try {
      await agent.servicePurge({
        serviceId: "",
        databaseId: row.id,
        volumeRoot: `${DATABASE_VOLUMES_ROOT}/${row.volume_name}`,
        // The row does not store the image. `version` cannot tell it either: a
        // restart moves to the current template without updating that column.
        images: [templates[row.kind].image],
      })
    } catch (err) {
      if (isAgentTooOld(err)) throw new DatabaseAgentTooOldError(err)
      throw err
    }
  }
}
