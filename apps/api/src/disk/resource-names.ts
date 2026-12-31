// SPDX-License-Identifier: AGPL-3.0-only
import { apps, databases, services } from "@ploydok/db"
import type { Db } from "@ploydok/db"
import { volumeName } from "../databases/spawner"
import { imageRepoForApp } from "../services/runtime-containers"

/**
 * Names the reader chose, for what the agent only knows by id, by image or by
 * folder. Null when no application, database or service matches any more.
 */
export async function resourceNames(
  db: Db
): Promise<(technical: string) => string | null> {
  const columns = <T extends typeof apps | typeof databases | typeof services>(
    table: T
  ) => db.select({ id: table.id, name: table.name }).from(table as typeof apps)
  const [appRows, databaseRows, serviceRows] = await Promise.all([
    columns(apps),
    columns(databases),
    columns(services),
  ])
  const names = new Map<string, string>()
  for (const { id, name } of [...appRows, ...databaseRows, ...serviceRows])
    names.set(id, name)
  for (const { id, name } of databaseRows) names.set(volumeName(id), name)
  for (const { id, name } of appRows) {
    names.set(imageRepoForApp(id), name)
    names.set(`preview-${imageRepoForApp(id)}`, `${name} (preview)`)
  }
  return (technical) =>
    names.get(technical) ??
    // `tmp-svc-<id>-<slug>`: neither part has a fixed length.
    serviceRows.find(({ id }) => technical.startsWith(`tmp-svc-${id}-`))
      ?.name ??
    null
}
