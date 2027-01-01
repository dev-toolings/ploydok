// SPDX-License-Identifier: AGPL-3.0-only
import { eq } from "drizzle-orm"
import { services } from "@ploydok/db"
import { getServiceForUser } from "@ploydok/db/queries"
import { createAgentClient } from "../agent/client.js"
import { CONNECTOR_TEMPLATE, connectorCompose } from "../cloudflare/connector"
import { childLogger } from "../logger"
import {
  getCatalog,
  getTemplateFiles,
  isSafeTemplateId,
  UpstreamUnavailableError,
} from "../marketplace/catalog"
import { applyImageUpdate, planImageUpdate } from "../marketplace/image-update"
import { prepareTemplateInstall } from "../marketplace/template-toml.js"
import {
  removeComposeSwarmServices,
  swarmAgentFromGrpc,
  waitForSwarmServiceCondition,
} from "../worker/compose-swarm.js"
import {
  planServiceStack,
  serviceRuntimeMode,
  startService,
} from "./marketplace-orchestrator"
import { resolveServiceCompose } from "./service-secrets"
import type { OrchestratorDeps } from "./marketplace-orchestrator"
import type { ServiceRow } from "@ploydok/db"
import type { ServiceUpdatePreview } from "@ploydok/shared"

const log = childLogger("service-update")

function fail(code: string, message: string): Error {
  return Object.assign(new Error(message), { code })
}

// An update passes through "stopped". Without this, a click on Start or
// Delete during that window would act on a half-replaced stack.
const busy = new Set<string>()

export async function withServiceLock<T>(
  serviceId: string,
  action: () => Promise<T>
): Promise<T> {
  if (busy.has(serviceId)) {
    throw fail("CONFLICT", "Another operation is running on this service")
  }
  busy.add(serviceId)
  try {
    return await action()
  } finally {
    busy.delete(serviceId)
  }
}

export async function previewServiceUpdate(
  service: ServiceRow
): Promise<ServiceUpdatePreview> {
  const catalog = await getCatalog()
  const template = catalog.templates.find(
    ({ id }) => id === service.template_id
  )
  const base = {
    currentVersion: service.template_version,
    templateVersion: template?.version ?? null,
    available: false,
    images: [],
  }
  const connector = service.template_id === CONNECTOR_TEMPLATE
  if (!connector && !template && catalog.unavailable) {
    throw new UpstreamUnavailableError("template registry is unreachable")
  }
  if (!connector && (!template || !isSafeTemplateId(template.id))) {
    return { ...base, blockedBy: "templateMissing" }
  }
  if (serviceRuntimeMode(service) === "docker") {
    return { ...base, blockedBy: "runtime" }
  }
  const files = connector
    ? { dockerCompose: connectorCompose }
    : await getTemplateFiles(service.template_id)
  const installed = await resolveServiceCompose(service)
  let plan
  try {
    // Helpers generate throwaway values here: only images and mounts are read.
    const { composeResolved } = prepareTemplateInstall({
      compose: files.dockerCompose,
      ...("templateToml" in files ? { templateToml: files.templateToml } : {}),
      projectSlug: service.slug,
      serviceId: service.id,
    })
    plan = planImageUpdate(installed, composeResolved)
  } catch (err) {
    log.warn({ err, serviceId: service.id }, "template cannot be compared")
    return { ...base, blockedBy: "incompatible" }
  }
  return {
    ...base,
    ...plan,
    available:
      !plan.blockedBy &&
      plan.images.some((image) => !image.held && image.current !== image.next),
  }
}

type UpdateDeps = OrchestratorDeps & { pollMs?: number }

/**
 * Swarm acknowledges a removal before its containers exit. Two databases on
 * one volume corrupt it, so the new stack waits for the old one to be gone.
 */
async function waitContainersGone(
  { agent, pollMs = 500 }: UpdateDeps,
  serviceId: string
): Promise<void> {
  const deadline = Date.now() + 60_000
  for (;;) {
    const { containers } = await agent.listContainers({ kindFilter: "service" })
    if (!containers.some((item) => item.serviceId === serviceId)) return
    if (Date.now() >= deadline) {
      throw new Error("Previous containers are still running")
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs))
  }
}

/**
 * Replaces the images of an installed service and keeps its configuration and
 * volumes. Images are pulled first, so a missing one never stops the service.
 * If the new version does not start, the previous Compose file is restored.
 */
export function updateServiceImages(
  deps: UpdateDeps,
  userId: string,
  serviceId: string
): Promise<void> {
  return withServiceLock(serviceId, async () => {
    const { agent, db } = deps
    const service = await getServiceForUser(db, serviceId, userId)
    if (!service) throw fail("NOT_FOUND", "Service not found")
    if (!["running", "stopped", "failed"].includes(service.status ?? "")) {
      throw fail(
        "CONFLICT",
        `Service cannot be updated (current: ${service.status})`
      )
    }
    const preview = await previewServiceUpdate(service)
    if (preview.blockedBy) {
      throw fail("UPDATE_BLOCKED", `Update blocked: ${preview.blockedBy}`)
    }
    const targets = preview.images.map((image) =>
      image.held ? image.current : image.next
    )
    // Also refreshes moving tags, which Swarm would otherwise reuse from cache.
    for (const image of new Set(targets)) {
      for await (const _progress of agent.imagePull({
        image,
        registryAuth: undefined,
      })) {
        // Drain the stream: it rejects when the pull fails.
      }
    }

    const swarm = deps.swarm ?? swarmAgentFromGrpc(createAgentClient())
    const names = planServiceStack(service, "names", userId).services.map(
      ({ name }) => name
    )
    // "stopped" with no Swarm name is a state Start knows how to resume, so a
    // crash after this write leaves a service the owner can start again.
    const replaceWith = async (
      values: Pick<ServiceRow, "compose_raw" | "template_version">
    ) => {
      await removeComposeSwarmServices(swarm, names, true)
      await db
        .update(services)
        .set({
          ...values,
          status: "stopped",
          swarm_service_names: [],
          updated_at: new Date(),
        })
        .where(eq(services.id, serviceId))
      await waitContainersGone(deps, serviceId)
    }
    const next = {
      compose_raw: applyImageUpdate(service.compose_raw, preview.images),
      template_version: preview.templateVersion ?? service.template_version,
    }
    const start = async () => {
      if (service.status !== "running") return
      await startService({ ...deps, swarm }, userId, serviceId)
    }

    try {
      await replaceWith(next)
      await start()
      if (service.status === "running") {
        const plan = planServiceStack(
          { ...service, compose_raw: next.compose_raw },
          "names",
          userId
        )
        for (const spec of plan.services) {
          if (!spec.healthcheck || spec.healthcheck.test[0] === "NONE") continue
          await waitForSwarmServiceCondition(swarm, {
            serviceName: spec.name,
            condition: "service_healthy",
            replicas: spec.replicas,
            restartPolicy: spec.restartPolicy,
          })
        }
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      log.error({ err, serviceId }, "service update failed, restoring")
      try {
        await replaceWith({
          compose_raw: service.compose_raw,
          template_version: service.template_version,
        })
        await start()
      } catch (restoreError) {
        log.error({ err: restoreError, serviceId }, "service restore failed")
        throw fail("UPDATE_FAILED", reason)
      }
      throw fail("UPDATE_ROLLED_BACK", reason)
    }
    log.info({ serviceId, targets }, "service images updated")
  })
}
