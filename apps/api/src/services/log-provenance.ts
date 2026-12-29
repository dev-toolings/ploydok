// SPDX-License-Identifier: AGPL-3.0-only
import type { AppRow, ServiceRow } from "@ploydok/db/queries"
import type { Agent } from "../agent"
import { resolveRuntimeContainer } from "./runtime-containers"

export interface LogContainer {
  id: string
  name: string
  index: number
}

// Preserve the stored order: service log endpoints select by this index.
export async function logContainers(
  agent: Agent,
  refs: Array<string>
): Promise<Array<LogContainer>> {
  try {
    const { containers } = await agent.listContainers({ kindFilter: "" })
    return refs.flatMap((ref, index) => {
      const container = containers.find((c) => c.id === ref || c.name === ref)
      return container
        ? [{ id: container.id, name: container.name, index }]
        : []
    })
  } catch {
    // Provenance is optional; a failed inventory must not prevent log delivery.
    return []
  }
}

export async function serviceLogSource(
  agent: Agent,
  service: Pick<
    ServiceRow,
    "id" | "runtime_mode" | "container_ids" | "swarm_service_names"
  >,
  index: number
) {
  const names = service.swarm_service_names ?? []
  const mode = service.runtime_mode ?? (names.length ? "swarm" : "docker")
  if (mode !== "swarm") {
    const ids = service.container_ids ?? []
    const containerId = ids[index]
    if (!containerId) return null
    return { containerId, containers: await logContainers(agent, ids), index }
  }

  if (!names[index]) return null
  const inventory = await agent.listContainers({ kindFilter: "service" })
  // The agent exposes task names (<service>.<slot>.<task>), not Swarm labels.
  // Prefer running replicas and break ties independently of inventory order.
  const tasks = inventory.containers
    .filter(
      (task) =>
        task.kind === "service" &&
        task.appId === service.id &&
        task.serviceId === service.id
    )
    .sort(
      (a, b) =>
        Number(b.status === "running") - Number(a.status === "running") ||
        a.name.localeCompare(b.name, "en", { numeric: true }) ||
        a.id.localeCompare(b.id)
    )
  const containers = names.flatMap((name, index) => {
    const task = tasks.find(
      (task) => /^(.+)\.\d+\.[a-z0-9]+$/.exec(task.name)?.[1] === name
    )
    return task ? [{ id: task.id, name: task.name, index }] : []
  })
  const containerId = containers.find((item) => item.index === index)?.id
  return containerId ? { containerId, containers, index } : null
}

export async function appLogSource(
  agent: Agent,
  app: Pick<AppRow, "id" | "runtime_mode" | "container_id">,
  requestedId?: string
): Promise<{ containers: Array<LogContainer>; index: number } | null> {
  const appId = app.id
  const inventory = await agent.listContainers({ kindFilter: "" })
  const selected = requestedId
    ? inventory.containers.find(
        (container) =>
          container.id === requestedId &&
          container.appId === appId &&
          (!container.kind || container.kind === "app")
      )
    : await resolveRuntimeContainer(
        { listContainers: async () => inventory },
        {
          appId,
          // During a rollback the newest task can be unhealthy while its
          // predecessor is still serving requests. Use the live inventory.
          preferredContainerRef:
            app.runtime_mode === "swarm" ? null : app.container_id,
        }
      )
  if (!selected) return null
  const containers = inventory.containers
    .filter(
      (container) =>
        container.id === selected.id ||
        (container.appId === appId &&
          (!container.kind || container.kind === "app"))
    )
    .map((container, index) => ({
      id: container.id,
      name: container.name,
      index,
    }))
  return {
    containers,
    index: containers.findIndex((container) => container.id === selected.id),
  }
}
