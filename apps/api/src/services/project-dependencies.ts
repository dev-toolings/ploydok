// SPDX-License-Identifier: AGPL-3.0-only
import { inArray } from "drizzle-orm"
import { app_db_links, type Db } from "@ploydok/db"
import type { ProjectDependency } from "@ploydok/shared"
import { buildEnvForDeploy } from "../secrets/resolver"
import type { listProjectResources } from "./project-overview"

type Resources = Awaited<ReturnType<typeof listProjectResources>>

// Only recognized destinations leave the server. Never return the input,
// the variable name, the host or credentials embedded in a connection URL.
export function matchDependencies(
  resources: Resources,
  references: Map<string, string[]>,
  links: Array<{ app_id: string; database_id: string }>
): ProjectDependency[] {
  const edges = new Map<string, ProjectDependency>()
  const hosts = new Map<string, string | null>()
  const nodes = new Set<string>()
  for (const resource of resources) {
    const node = resource.type + ":" + resource.id
    nodes.add(node)
    for (const raw of resource.hosts ?? []) {
      if (!raw) continue
      const host = raw.toLowerCase()
      // A shared hostname alone cannot identify the destination.
      hosts.set(host, hosts.has(host) && hosts.get(host) !== node ? null : node)
    }
  }
  for (const [id, values] of references) {
    const source = "app:" + id
    if (!nodes.has(source)) continue
    for (const value of values) {
      if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) continue
      let host: string
      try {
        host = new URL(value).hostname.toLowerCase()
      } catch {
        continue
      }
      const target = hosts.get(host)
      if (!target || target === source) continue
      edges.set(source + ">" + target, { source, target, kind: "runtime" })
    }
  }
  for (const row of links) {
    const source = "app:" + row.app_id
    const target = "database:" + row.database_id
    if (nodes.has(source) && nodes.has(target)) {
      edges.set(source + ">" + target, { source, target, kind: "database" })
    }
  }
  return [...edges.values()]
}

export async function projectDependencies(db: Db, resources: Resources) {
  const ids = resources.filter((r) => r.type === "app").map((r) => r.id)
  if (!ids.length) return []
  const links = await db
    .select({
      app_id: app_db_links.app_id,
      database_id: app_db_links.database_id,
    })
    .from(app_db_links)
    .where(inArray(app_db_links.app_id, ids))
  const references = new Map<string, string[]>()
  for (const id of ids) {
    const env = await buildEnvForDeploy(db, id, "prod", "runtime")
    references.set(
      id,
      Object.values(env).filter((value) => value.includes("://"))
    )
  }
  return matchDependencies(resources, references, links)
}
