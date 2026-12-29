// SPDX-License-Identifier: AGPL-3.0-only
import { parseDocument } from "yaml"
import { composeToContainers } from "./compose-to-containers"
import type {
  ServiceImageHold,
  ServiceImageUpdate,
  ServiceUpdateBlock,
} from "@ploydok/shared"

// Engines that refuse to open data written by another release. The number is
// how many leading version parts must match for the files to stay readable.
const DATA_ENGINES: Record<string, number> = {
  postgres: 1,
  postgis: 1,
  pgvector: 1,
  timescaledb: 1,
  "timescaledb-ha": 1,
  mysql: 1,
  mariadb: 1,
  percona: 1,
  mongo: 1,
  elasticsearch: 1,
  opensearch: 1,
  meilisearch: 2,
}

function parseImage(image: string) {
  const [name = "", digest] = image.split("@")
  const slash = name.lastIndexOf("/")
  const colon = name.indexOf(":", slash + 1)
  const repository = colon === -1 ? name : name.slice(0, colon)
  const tag = colon === -1 ? "latest" : name.slice(colon + 1)
  // Vector and GIS builds carry the engine version behind a prefix (pg16).
  const match = /^(?:v|pg)?(\d+(?:\.\d+)*)/.exec(tag)
  return {
    repository,
    digest,
    version: match?.[1]?.split(".").map(Number),
  }
}

function isOlder(next: Array<number>, current: Array<number>): boolean {
  for (let i = 0; i < Math.min(next.length, current.length); i++) {
    if (next[i] !== current[i]) return next[i]! < current[i]!
  }
  return false
}

function holdReason(
  current: string,
  next: string
): ServiceImageHold | undefined {
  if (current === next) return undefined
  const from = parseImage(current)
  const to = parseImage(next)
  const engine = from.repository.slice(from.repository.lastIndexOf("/") + 1)
  const parts = DATA_ENGINES[engine]
  if (parts !== undefined) {
    const same =
      from.repository === to.repository &&
      from.version !== undefined &&
      to.version !== undefined &&
      Array.from({ length: parts }).every(
        (_, i) => from.version![i] === to.version![i]
      )
    if (!same) return "dataMajor"
  }
  if (from.repository !== to.repository) return undefined
  if (from.version && to.version) {
    return isOlder(to.version, from.version) ? "older" : undefined
  }
  // Without a version on the installed side, the pinned one could be older.
  if (!from.version && to.version) return from.digest ? "digest" : "floating"
  return undefined
}

function describe(compose: string) {
  const containers = composeToContainers({
    compose,
    runtime: "docker",
    servicePrefix: "compare",
    network: "compare",
    labels: {},
  })
  return new Map(
    containers.map((container) => [
      container.composeName ?? container.name,
      {
        image: container.image,
        storage: container.volumes
          .map((volume) => `${volume.hostPath}:${volume.containerPath}`)
          .sort()
          .join("\n"),
      },
    ])
  )
}

/** Both inputs are resolved Compose files. */
export function planImageUpdate(
  installedCompose: string,
  templateCompose: string
): { images: Array<ServiceImageUpdate>; blockedBy?: ServiceUpdateBlock } {
  const installed = describe(installedCompose)
  const template = describe(templateCompose)
  if (
    installed.size !== template.size ||
    [...installed.keys()].some((name) => !template.has(name))
  ) {
    return { images: [], blockedBy: "services" }
  }
  const images: Array<ServiceImageUpdate> = []
  let storageMoved = false
  for (const [service, current] of installed) {
    const next = template.get(service)!
    const held = holdReason(current.image, next.image)
    // A held image keeps its version, so it also keeps its data folder.
    if (!held && current.storage !== next.storage) storageMoved = true
    images.push({
      service,
      current: current.image,
      next: next.image,
      ...(held ? { held } : {}),
    })
  }
  return storageMoved ? { images, blockedBy: "storage" } : { images }
}

/** Only image lines change: secrets, domain and volumes stay as installed. */
export function applyImageUpdate(
  compose: string,
  images: Array<ServiceImageUpdate>
): string {
  const changes = images.filter((i) => !i.held && i.current !== i.next)
  if (!changes.length) return compose
  const document = parseDocument(compose)
  for (const { service, next } of changes) {
    document.setIn(["services", service, "image"], next)
  }
  return document.toString({ lineWidth: 0 })
}
