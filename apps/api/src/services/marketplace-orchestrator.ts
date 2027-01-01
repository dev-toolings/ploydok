// SPDX-License-Identifier: AGPL-3.0-only
import { belongsToOrganization } from "./application-projects"
import {
  CONNECTOR_TEMPLATE,
  connectorCompose,
  secureConnectorCompose,
} from "../cloudflare/connector"
import { protectServiceSecrets, resolveServiceCompose } from "./service-secrets"
import { ADMINER_TEMPLATE_ID, adminerTemplateFiles } from "../adminer/template"
import { nanoid } from "nanoid"
import { status as GrpcStatus } from "@grpc/grpc-js"
import { eq } from "drizzle-orm"
import { services, projects } from "@ploydok/db"
import {
  insertService,
  updateServiceStatus,
  updateServiceContainers,
  updateServiceSwarmNames,
  markServiceDeleting,
  uniqueServiceSlug,
  getServiceForUser,
  hasRole,
  getServiceById,
  createCreationSaga,
  claimCreationSaga,
  fenceCreationSaga,
  recordClaimedCreationSagaStep,
  completeClaimedCreationSaga,
  beginClaimedCreationSagaCompensation,
  completeClaimedCreationSagaCompensation,
  retryClaimedCreationSaga,
} from "@ploydok/db/queries"
import type { ServiceRow, Db } from "@ploydok/db"
import { childLogger } from "../logger"
import {
  assertOrgQuota,
  QuotaExceededError,
} from "../billing/feature-gate"
import { env } from "../env"
import {
  buildPublicOrigin,
  deriveDefaultAppDomainBase,
} from "../domains/app-domain"
import {
  assertDomainAvailable,
  lockDomain,
} from "../domains/availability"
import { enqueueWithDbRow } from "../worker/queue-enqueue"
import { serviceInstallQueue } from "../worker/queues"
import { isAlreadyExists, isNotFound, toAgentError } from "../agent"
import type { Agent } from "../agent"
import type { CaddyClient } from "../caddy/client.js"
import { getSharedCaddy, getSharedAgent } from "../debug/singletons.js"
import { createAgentClient } from "../agent/client.js"
import {
  removeServiceRoute,
  ServiceHasNoEntrypointError,
  upsertServiceRoute,
} from "../caddy/service-routes.js"
import { ensureCaddyOnProjectNetwork } from "../caddy/attachment.js"
import { ensureProjectNetwork, ensureProjectSwarmNetwork } from "./projects.js"
import {
  composeToContainers,
  composeVolumeRoot,
  type ComposeContainer,
} from "../marketplace/compose-to-containers.js"
import { prepareTemplateInstall } from "../marketplace/template-toml.js"
import {
  deployPlannedComposeStack,
  COMPOSE_AGENT_TOO_OLD,
  composeSwarmPrefix,
  planComposeSwarmDeploy,
  plannedServiceToSpec,
  removeComposeSwarmServices,
  swarmAgentFromGrpc,
  waitForDockerContainerCondition,
  waitForSwarmServiceCondition,
  DependencyWaitError,
  type DockerDependencyAgent,
  type ComposeSwarmAgent,
  type PlannedComposeStack,
} from "../worker/compose-swarm.js"

const log = childLogger("marketplace-orchestrator")

export interface OrchestratorDeps {
  agent: Pick<
    Agent,
    | "imagePull"
    | "containerCreate"
    | "containerStart"
    | "containerStop"
    | "containerRemove"
    | "listContainers"
    | "servicePurge"
  > &
    DockerDependencyAgent
  db: Db
  caddy?: Pick<CaddyClient, "upsertRoute" | "removeRoute">
  swarm?: ComposeSwarmAgent
}

function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
}

function serviceKindToken(service: Pick<ServiceRow, "id" | "slug">): string {
  return `svc-${service.id}-${service.slug}`.slice(0, 40)
}

/**
 * Slugs are only unique per project, so the Swarm name carries the service id:
 * a create that reports AlreadyExists can then only be this service's replay.
 */
export function planServiceStack(
  service: Pick<ServiceRow, "id" | "slug" | "compose_raw">,
  network: string,
  ownerId: string
): PlannedComposeStack {
  return planComposeSwarmDeploy({
    compose: service.compose_raw,
    kindToken: serviceKindToken(service),
    network,
    labels: {
      "ploydok.kind": "service",
      "ploydok.service_id": service.id,
      "ploydok.app_id": service.id,
      "ploydok.owner_id": ownerId,
    },
  })
}

async function waitForServiceStack(
  swarm: ComposeSwarmAgent,
  plan: PlannedComposeStack,
  publicEntrypoint?: string,
  onPoll?: () => Promise<void>
) {
  // Swarm accepts the spec before scheduling tasks. A completed dependency
  // can already have exited by this point, but an ingress target must run.
  const jobs = new Set(plan.services.flatMap((service) =>
    service.dependsOn.filter((name) =>
      service.dependsOnConditions?.[name] === "service_completed_successfully"
    )
  ))
  for (const spec of plan.services) {
    await waitForSwarmServiceCondition(swarm, {
      serviceName: spec.name,
      condition: jobs.has(spec.composeName) && spec.name !== publicEntrypoint
        ? "service_completed_successfully"
        : "service_started",
      replicas: spec.replicas,
      restartPolicy: spec.restartPolicy,
      ...(onPoll ? { onPoll } : {}),
    })
  }
}

export function planServiceContainers(
  service: Pick<ServiceRow, "id" | "compose_raw">,
  network: string,
  ownerId: string
): ComposeContainer[] {
  return composeToContainers({
    compose: service.compose_raw,
    runtime: "docker",
    servicePrefix: `ploydok-svc-${service.id}`,
    network,
    labels: {
      "ploydok.kind": "service",
      "ploydok.service_id": service.id,
      "ploydok.app_id": service.id,
      "ploydok.owner_id": ownerId,
      "ploydok.runtime": "docker",
    },
  })
}

export function serviceRuntimeMode(
  service: Pick<ServiceRow, "runtime_mode" | "container_ids" | "swarm_service_names">
): "docker" | "swarm" {
  // The fallback keeps rows written before the runtime_mode migration
  // operable while all new rows use the persisted column.
  return (
    service.runtime_mode ??
    (service.swarm_service_names?.length ? "swarm" : "docker")
  )
}

function agentPortsForContainer(container: ComposeContainer) {
  return container.ports
    .filter((port) => port.hostIp)
    .map((port) => ({ ...port, hostIp: port.hostIp! }))
}

function declaredRouteTarget(
  serviceId: string,
  serviceName: string | null | undefined,
  port: number | null | undefined,
  containers: Array<Pick<ComposeContainer, "name" | "composeName">>
): { name: string; port: number } | undefined {
  if (serviceName == null || port == null) return undefined
  const container = containers.find((candidate) => candidate.composeName === serviceName)
  if (!container) {
    throw new ServiceHasNoEntrypointError(serviceId)
  }
  return { name: container.name, port }
}

export async function installFromTemplate(
  deps: OrchestratorDeps,
  userId: string,
  input: {
    projectId: string
    applicationProjectId?: string | undefined
    applicationEnvironmentId?: string | undefined
    templateId: string
    templateVersion: string
    name: string
    compose: string
    templateToml?: string
    connectorToken?: string
  }
): Promise<ServiceRow> {
  const { db } = deps

  const projectRows = await db
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.id, input.projectId))
    .limit(1)
  if (!projectRows[0]) {
    throw Object.assign(new Error("Project not found"), { code: "NOT_FOUND" })
  }
  if (!(await hasRole(db, input.projectId, userId, ["owner", "admin"]))) {
    throw Object.assign(new Error("Forbidden"), { code: "FORBIDDEN" })
  }

  if (
    !(await belongsToOrganization(
      db,
      input.projectId,
      input.applicationProjectId,
      input.applicationEnvironmentId
    ))
  ) {
    throw Object.assign(new Error("Application project not found"), { code: "NOT_FOUND" })
  }

  const quota = await assertOrgQuota(db, input.projectId, "services_count")
  if (!quota.ok) {
    throw new QuotaExceededError(quota.body)
  }

  const serviceId = nanoid()
  const baseSlug = slugify(input.name) || "service"
  const slug = await uniqueServiceSlug(db, input.projectId, baseSlug)
  const domainBase = deriveDefaultAppDomainBase({
    explicitBase: env.PLOYDOK_DOMAIN_BASE,
    publicHost: env.PLOYDOK_PUBLIC_HOST,
  })
  const publicOrigin = buildPublicOrigin({
    scheme: env.PLOYDOK_PUBLIC_SCHEME,
    host: env.PLOYDOK_PUBLIC_HOST,
    port: env.PLOYDOK_PUBLIC_PORT,
  })

  const connector = input.templateId === CONNECTOR_TEMPLATE
  if (connector && !input.connectorToken) {
    throw Object.assign(new Error("CF_TUNNEL_TOKEN"), {
      code: "VALIDATION_ERROR",
    })
  }
  // Ploydok signs database access with the secret of this service, so its files
  // come from this release and never from the request.
  const files =
    input.templateId === ADMINER_TEMPLATE_ID
      ? adminerTemplateFiles
      : { dockerCompose: input.compose, templateToml: input.templateToml }
  const prepared = prepareTemplateInstall({
    compose: connector ? connectorCompose : files.dockerCompose,
    ...(!connector && files.templateToml !== undefined
      ? { templateToml: files.templateToml }
      : {}),
    projectSlug: slug,
    serviceId,
    domainBase,
    publicOrigin,
    publicScheme: env.PLOYDOK_PUBLIC_SCHEME,
  })
  const {
    composeResolved,
    generatedVars,
    domain,
    declaredEntrypoint,
    runtimeMode,
  } = prepared
  const protectedValues = connector
    ? await secureConnectorCompose(composeResolved, input.connectorToken!)
    : await protectServiceSecrets(composeResolved, generatedVars)
  const accepted = await enqueueWithDbRow({
    db,
    queue: serviceInstallQueue,
    jobName: "service.install.requested",
    insertRow: async (tx) => {
      const txDb = tx as unknown as Db
      if (domain) {
        await lockDomain(txDb, domain)
        await assertDomainAvailable(txDb, domain)
      }
      const row = await insertService(tx, {
        id: serviceId,
        project_id: input.projectId,
        application_project_id: input.applicationProjectId,
        application_environment_id: input.applicationEnvironmentId,
        name: input.name,
        slug,
        template_id: input.templateId,
        template_version: input.templateVersion,
        status: "pending",
        runtime_mode: runtimeMode,
        ...protectedValues,
        domain,
        entrypoint_service_name: declaredEntrypoint?.serviceName ?? null,
        entrypoint_port: declaredEntrypoint?.port ?? null,
        container_ids: [],
      })
      await createCreationSaga(tx, {
        resourceType: "service",
        resourceId: serviceId,
        projectId: input.projectId,
        requestedByUserId: userId,
        completedSteps: ["service_persisted"],
      })
      return row
    },
    buildPayload: (row) => ({ serviceId: row.id }),
  })
  return accepted.row
}

/** Shared by the outbox worker and the existing resource creation reconciler. */
export async function resumeServiceCreation(
  deps: OrchestratorDeps,
  serviceId: string
): Promise<boolean> {
  const { db } = deps
  const caddy = deps.caddy ?? getSharedCaddy()
  const swarm = deps.swarm ?? swarmAgentFromGrpc(createAgentClient())
  const claim = await claimCreationSaga(db, "service", serviceId)
  if (!claim) return false
  const token = claim.token
  let compensating = claim.saga.state === "compensating"
  async function fence(leaseMs = 30_000) {
    if (!(await fenceCreationSaga(db, "service", serviceId, token, { leaseMs }))) {
      throw new Error("service creation saga lease lost")
    }
  }
  try {
    const service = await getServiceById(db, serviceId)
    const runtimeMode = service ? serviceRuntimeMode(service) : "swarm"
    const discovered =
      service && runtimeMode === "docker"
        ? (await deps.agent.listContainers({ kindFilter: "service" })).containers
        : []
    const discoveredForService = discovered.filter(
      (container) => container.serviceId === serviceId
    )
    const containerIds = [
      ...new Set([
        ...(service?.container_ids ?? []),
        ...(claim.saga.owned_resources.containerIds ?? []),
        ...discoveredForService.map((container) => container.id),
      ]),
    ]
    const swarmNames = [
      ...new Set([
        ...(service?.swarm_service_names ?? []),
        ...(claim.saga.owned_resources.swarmServiceNames ?? []),
      ]),
    ]
    const ownerId = claim.saga.requested_by_user_id
    compensating ||=
      !service ||
      service.status === "deleting" ||
      !ownerId ||
      claim.saga.attempt_count >= claim.saga.max_attempts
    if (compensating || !service || !ownerId) {
      if (
        !(await beginClaimedCreationSagaCompensation(
          db,
          "service",
          serviceId,
          token
        ))
      )
        throw new Error("service compensation lease lost")
      await fence()
      await removeServiceRoute(caddy, serviceId)
      for (const containerId of [...containerIds].reverse()) {
        await fence()
        try {
          await deps.agent.containerRemove({
            containerId,
            force: true,
            removeVolumes: false,
          })
        } catch (error) {
          if (!isNotFound(toAgentError(error))) throw error
        }
      }
      for (const serviceName of [...swarmNames].reverse()) {
        await fence()
        try {
          await swarm.serviceRemove({ serviceName })
        } catch (error) {
          if (!isNotFound(toAgentError(error))) throw error
        }
      }
      await db.transaction(async (tx) => {
        if (!(await fenceCreationSaga(tx, "service", serviceId, token)))
          throw new Error("service compensation lease lost")
        if (service) {
          if (runtimeMode === "docker") {
            await updateServiceContainers(tx as unknown as Db, serviceId, [])
          } else {
            await updateServiceSwarmNames(tx as unknown as Db, serviceId, [])
          }
          await updateServiceStatus(tx as unknown as Db, serviceId, "failed")
        }
        if (
          !(await completeClaimedCreationSagaCompensation(
            tx,
            "service",
            serviceId,
            token,
            claim.saga.last_error ?? "service creation compensated"
          ))
        )
          throw new Error("service compensation lease lost")
      })
      return true
    }

    await fence()
    const compose = await resolveServiceCompose(service)
    if (runtimeMode === "docker") {
      const network = await ensureProjectNetwork(db, service.project_id)
      if (service.domain) await ensureCaddyOnProjectNetwork(getSharedAgent(), network)
      const containers = planServiceContainers(
        { id: service.id, compose_raw: compose },
        network,
        ownerId
      )
      async function recordContainer(containerId: string, name: string) {
        if (!containerIds.includes(containerId)) containerIds.push(containerId)
        await db.transaction(async (tx) => {
          if (
            !(await recordClaimedCreationSagaStep(
              tx,
              "service",
              serviceId,
              token,
              `container:${name}`,
              { containerIds }
            ))
          ) {
            throw new Error(
              "service creation saga lease lost while recording container"
            )
          }
          await updateServiceContainers(tx as unknown as Db, serviceId, [
            ...containerIds,
          ])
        })
      }

      const containerIdsByComposeName = new Map<string, string>()
      for (const spec of containers) {
        const existing = discoveredForService.find(
          (container) => container.name.replace(/^\//, "") === spec.name
        )
        if (existing) containerIdsByComposeName.set(spec.composeName ?? spec.name, existing.id)
      }
      const completedDependencies = new Set(
        containers.flatMap((container) =>
          Object.entries(container.dependsOnConditions ?? {})
            .filter(([, condition]) => condition === "service_completed_successfully")
            .map(([dependency]) => dependency)
        )
      )

      async function waitForDockerDependencies(spec: ComposeContainer) {
        for (const dependency of spec.dependsOn) {
          const condition =
            spec.dependsOnConditions?.[dependency] ?? "service_started"
          const dependencySpec = containers.find(
            (candidate) => candidate.composeName === dependency
          )
          if (!dependencySpec) {
            throw new DependencyWaitError({
              dependency,
              condition,
              message: `Docker dependency ${dependency} is not present in the deployment plan`,
            })
          }
          if (
            condition === "service_healthy" &&
            (!dependencySpec.healthcheck ||
              dependencySpec.healthcheck.test[0] === "NONE")
          ) {
            throw new DependencyWaitError({
              dependency,
              condition,
              message: `Docker dependency ${dependency} declares service_healthy but has no usable healthcheck`,
            })
          }
          const dependencyId = containerIdsByComposeName.get(dependency)
          if (!dependencyId) {
            throw new DependencyWaitError({
              dependency,
              condition,
              message: `Docker dependency ${dependency} was not created before ${spec.composeName ?? spec.name}`,
            })
          }
          await waitForDockerContainerCondition(deps.agent, {
            containerId: dependencyId,
            dependency,
            condition,
            restartPolicy: dependencySpec.restartPolicy,
            onPoll: () => fence(),
          })
          await fence()
          await db.transaction(async (tx) => {
            if (
              !(await recordClaimedCreationSagaStep(
                tx,
                "service",
                serviceId,
                token,
                `dependency:${spec.composeName ?? spec.name}:${dependency}:${condition}`
              ))
            ) {
              throw new Error(
                "service creation saga lease lost while recording dependency readiness"
              )
            }
          })
        }
      }

      for (const spec of containers) {
        await fence()
        await waitForDockerDependencies(spec)
        const existing = discoveredForService.find(
          (container) => container.name.replace(/^\//, "") === spec.name
        )
        let containerId = existing?.id
        if (!containerId) {
          for await (const _progress of deps.agent.imagePull({
            image: spec.image,
            registryAuth: undefined,
          })) {
            await fence()
          }
          await fence()
          const created = await deps.agent.containerCreate({
            name: spec.name,
            image: spec.image,
            env: spec.env,
            labels: spec.labels,
            network: spec.networks[0] ?? "",
            networks: spec.networks,
            ports: agentPortsForContainer(spec),
            volumes: spec.volumes,
            command: spec.command,
            compose: spec.runtime,
            restartPolicy: spec.restartPolicy,
            resourceLimits: undefined,
            user: spec.user ?? "",
            healthcheck: spec.healthcheck
              ? {
                  test: spec.healthcheck.test,
                  intervalSeconds: spec.healthcheck.intervalSeconds ?? 0,
                  timeoutSeconds: spec.healthcheck.timeoutSeconds ?? 0,
                  retries: spec.healthcheck.retries ?? 0,
                  startPeriodSeconds: spec.healthcheck.startPeriodSeconds ?? 0,
                }
              : undefined,
          })
          containerId = created.containerId
          if (!created.composeApplied) {
            await deps.agent.containerRemove({ containerId, force: true, removeVolumes: true })
            throw new Error(COMPOSE_AGENT_TOO_OLD)
          }
        }
        if (!containerId) throw new Error(`container ${spec.name} has no id`)
        containerIdsByComposeName.set(spec.composeName ?? spec.name, containerId)
        await recordContainer(containerId, spec.name)
        await fence()
        let alreadyCompleted = false
        const isOneShot =
          spec.restartPolicy === "no" ||
          completedDependencies.has(spec.composeName ?? spec.name)
        if (existing && isOneShot) {
          if (!deps.agent.inspectContainerHealth) {
            throw new DependencyWaitError({
              dependency: spec.composeName ?? spec.name,
              condition: "service_completed_successfully",
              message:
                `Cannot safely resume one-shot Docker dependency ` +
                `${spec.composeName ?? spec.name}: the agent does not support ` +
                "container inspection; refusing to restart an already finished container",
            })
          }
          let state
          try {
            state = await deps.agent.inspectContainerHealth({ containerId })
          } catch (error) {
            const detail = error instanceof Error ? error.message : String(error)
            const wrapped = new DependencyWaitError({
              dependency: spec.composeName ?? spec.name,
              condition: "service_completed_successfully",
              message:
                `Failed to inspect one-shot Docker dependency ` +
                `${spec.composeName ?? spec.name}: ${detail}`,
            })
            ;(wrapped as Error & { cause?: unknown }).cause = error
            throw wrapped
          }
          if (
            state.containerMissing ||
            state.state === undefined ||
            state.running === undefined ||
            state.exitCode === undefined
          ) {
            throw new DependencyWaitError({
              dependency: spec.composeName ?? spec.name,
              condition: "service_completed_successfully",
              message:
                `Cannot safely resume one-shot Docker dependency ` +
                `${spec.composeName ?? spec.name}: container inspection ` +
                "did not return a complete state; refusing to restart an ambiguous container",
            })
          }
          alreadyCompleted =
            state.state === "exited" &&
            state.running === false &&
            state.exitCode === 0
        }
        if (!alreadyCompleted) await deps.agent.containerStart({ containerId })
      }
      if (service.domain && containers.length) {
        await fence()
        try {
          await upsertServiceRoute(caddy, {
            serviceId,
            domain: service.domain,
            containers,
            ...(() => {
              const entrypoint = declaredRouteTarget(
                serviceId,
                service.entrypoint_service_name,
                service.entrypoint_port,
                containers
              )
              return entrypoint ? { entrypoint } : {}
            })(),
          })
        } catch (error) {
          if (service.entrypoint_service_name != null || !(error instanceof ServiceHasNoEntrypointError)) throw error
        }
      }
      log.info({ serviceId, serviceCount: containers.length }, "service deployed")
    } else {
      const network = await ensureProjectSwarmNetwork(db, service.project_id)
      if (service.template_id === CONNECTOR_TEMPLATE) {
        await ensureCaddyOnProjectNetwork(getSharedAgent(), network)
      }
      const plan = planServiceStack({ ...service, compose_raw: compose }, network, ownerId)
      const planned = plan.services.map((s) => s.name)
      // Every name is recorded before the first Swarm side effect, so a crash
      // between two creations still hands compensation the complete list.
      await db.transaction(async (tx) => {
        if (
          !(await recordClaimedCreationSagaStep(
            tx,
            "service",
            serviceId,
            token,
            "swarm_planned",
            { swarmServiceNames: planned }
          ))
        )
          throw new Error("service creation saga lease lost while planning")
        await updateServiceSwarmNames(tx as unknown as Db, serviceId, planned)
      })
      await fence()
      await swarm.swarmEnsureSingleNode({})
      for (const spec of plan.services) {
        await fence()
        for (const dependency of spec.dependsOn) {
          const condition =
            spec.dependsOnConditions?.[dependency] ?? "service_started"
          const dependencyService = plan.services.find(
            (candidate) => candidate.composeName === dependency
          )
          if (!dependencyService) {
            throw new DependencyWaitError({
              dependency,
              condition,
              message: `Swarm dependency ${dependency} is not present in the deployment plan`,
            })
          }
          if (
            condition === "service_healthy" &&
            (!dependencyService.healthcheck ||
              dependencyService.healthcheck.test[0] === "NONE")
          ) {
            throw new DependencyWaitError({
              dependency,
              condition,
              message: `Swarm dependency ${dependency} declares service_healthy but has no usable healthcheck`,
            })
          }
          await waitForSwarmServiceCondition(swarm, {
            serviceName: dependencyService.name,
            condition,
            replicas: dependencyService.replicas,
            restartPolicy: dependencyService.restartPolicy,
            onPoll: () => fence(),
          })
          await fence()
          await db.transaction(async (tx) => {
            if (
              !(await recordClaimedCreationSagaStep(
                tx,
                "service",
                serviceId,
                token,
                `dependency:${spec.composeName}:${dependency}:${condition}`
              ))
            ) {
              throw new Error(
                "service creation saga lease lost while recording dependency readiness"
              )
            }
          })
        }
        try {
          // A cold image pull inside serviceCreate can take up to 300s.
          await fence(360_000)
          await swarm.serviceCreate({ spec: plannedServiceToSpec(spec) })
        } catch (error) {
          if (!isAlreadyExists(toAgentError(error))) throw error
        }
      }
      const routeEntrypoint = service.entrypoint_service_name != null
        ? (() => {
            const target = plan.services.find(
              (candidate) => candidate.composeName === service.entrypoint_service_name
            )
            if (!target || service.entrypoint_port == null) {
              throw new ServiceHasNoEntrypointError(serviceId)
            }
            return { name: target.name, port: service.entrypoint_port }
          })()
        : plan.entrypoint
      await waitForServiceStack(swarm, plan, service.domain ? routeEntrypoint?.name : undefined, () => fence())
      if (service.domain && routeEntrypoint) {
        await fence()
        await ensureCaddyOnProjectNetwork(getSharedAgent(), network)
        await fence()
        await caddy.upsertRoute({
          accessLogs: false,
          host: service.domain,
          upstream: `${routeEntrypoint.name}:${routeEntrypoint.port}`,
          appId: serviceId,
        })
      }
      log.info({ serviceId, serviceCount: planned.length }, "service deployed")
    }
    await db.transaction(async (tx) => {
      if (!(await fenceCreationSaga(tx, "service", serviceId, token)))
        throw new Error("service creation saga lease lost at completion")
      await updateServiceStatus(tx as unknown as Db, serviceId, "running")
      if (!(await completeClaimedCreationSaga(tx, "service", serviceId, token)))
        throw new Error("service creation saga lease lost at completion")
    })
    return true
  } catch (error) {
    await retryClaimedCreationSaga(
      db,
      "service",
      serviceId,
      token,
      error,
      new Date(Date.now() + 5_000),
      new Date(),
      compensating || error instanceof DependencyWaitError
        ? "compensating"
        : "failed"
    )
    throw error
  }
}

export async function startService(
  deps: OrchestratorDeps,
  userId: string,
  serviceId: string
): Promise<void> {
  const { agent, db } = deps

  const svc = await getServiceForUser(db, serviceId, userId)
  if (!svc)
    throw Object.assign(new Error("Service not found"), { code: "NOT_FOUND" })
  if (svc.status !== "stopped" && svc.status !== "failed") {
    throw Object.assign(
      new Error(`Service is not in a startable state (current: ${svc.status})`),
      { code: "CONFLICT" }
    )
  }

  if (serviceRuntimeMode(svc) === "swarm") {
    const swarm = deps.swarm ?? swarmAgentFromGrpc(createAgentClient())
    const network = await ensureProjectSwarmNetwork(db, svc.project_id)
    if (svc.template_id === CONNECTOR_TEMPLATE) {
      await ensureCaddyOnProjectNetwork(getSharedAgent(), network)
    }
    const plan = planServiceStack({ ...svc, compose_raw: await resolveServiceCompose(svc) }, network, userId)
    const recorded = svc.swarm_service_names ?? []
    const names = [...new Set([...recorded, ...plan.services.map((s) => s.name)])]
    try {
      if (!recorded.length) {
        // Recorded before the first Swarm side effect, so that a crash still
        // leaves stopService the complete list.
        await updateServiceSwarmNames(db, serviceId, names)
        await deployPlannedComposeStack(swarm, plan)
      }
      await waitForServiceStack(swarm, plan, svc.domain ? plan.entrypoint?.name : undefined)
      if (svc.domain && plan.entrypoint) {
        await ensureCaddyOnProjectNetwork(getSharedAgent(), network)
      }
    } catch (error) {
      // An existing stack belongs to another start or to a crashed one. Its
      // names are recorded, so it can be stopped or started again.
      if (isAlreadyExists(toAgentError(error))) throw error
      // The status stays startable, so nothing may keep running behind it. If
      // removal fails, the recorded names keep the stack stoppable.
      try {
        await removeComposeSwarmServices(swarm, names, true)
        await updateServiceSwarmNames(db, serviceId, [])
      } catch (cleanupError) {
        log.error({ err: cleanupError, serviceId }, "failed start left Swarm services behind")
      }
      throw error
    }
    await updateServiceStatus(db, serviceId, "running")
    return
  }
  for (const containerId of svc.container_ids ?? []) {
    await agent.containerStart({ containerId })
  }
  await updateServiceStatus(db, serviceId, "running")
}

export async function stopService(
  deps: OrchestratorDeps,
  userId: string,
  serviceId: string
): Promise<void> {
  const { agent, db } = deps

  const svc = await getServiceForUser(db, serviceId, userId)
  if (!svc)
    throw Object.assign(new Error("Service not found"), { code: "NOT_FOUND" })
  // Recorded Swarm names mean the stack may be running after a failed start.
  // Pending and deleting stacks belong to the creation saga and to deletion.
  const leftoverStack =
    (svc.status === "stopped" || svc.status === "failed") &&
    serviceRuntimeMode(svc) === "swarm" &&
    Boolean(svc.swarm_service_names?.length)
  if (svc.status !== "running" && !leftoverStack) {
    throw Object.assign(
      new Error(`Service is not running (current: ${svc.status})`),
      { code: "CONFLICT" }
    )
  }

  if (serviceRuntimeMode(svc) === "swarm") {
    const swarmNames = svc.swarm_service_names ?? []
    const swarm = deps.swarm ?? swarmAgentFromGrpc(createAgentClient())
    // Strict: forgetting names after a failed removal would strand the stack.
    await removeComposeSwarmServices(swarm, swarmNames, true)
    await updateServiceSwarmNames(db, serviceId, [])
    await updateServiceStatus(db, serviceId, "stopped")
    return
  }
  for (const containerId of [...(svc.container_ids ?? [])].reverse()) {
    await agent.containerStop({ containerId, timeoutSeconds: 10 })
  }
  await updateServiceStatus(db, serviceId, "stopped")
}

/** Directory of the volumes and files of a service, whatever its Compose says. */
function serviceVolumeRoot(service: ServiceRow): string {
  return composeVolumeRoot(
    serviceRuntimeMode(service) === "swarm"
      ? composeSwarmPrefix(serviceKindToken(service))
      : `ploydok-svc-${service.id}`
  )
}

function serviceImages(service: ServiceRow): string[] {
  try {
    return [
      ...new Set(
        composeToContainers({
          compose: service.compose_raw,
          servicePrefix: "purge",
          network: "purge",
        }).map(({ image }) => image)
      ),
    ]
  } catch {
    // A Compose file refused by the current rules only leaves its images behind.
    return []
  }
}

/**
 * Stops everything a service runs and returns the step that erases what it
 * leaves on the host. Any failure throws before data is lost, so the caller
 * keeps the record and the deletion can be started again.
 */
export async function removeServiceRuntime(
  deps: OrchestratorDeps,
  userId: string,
  serviceId: string
): Promise<() => Promise<void>> {
  const { agent, db } = deps
  const caddy = deps.caddy ?? getSharedCaddy()

  const svc = await getServiceForUser(db, serviceId, userId)
  if (!svc)
    throw Object.assign(new Error("Service not found"), { code: "NOT_FOUND" })

  await markServiceDeleting(db, serviceId)

  if (serviceRuntimeMode(svc) === "swarm") {
    const swarmNames = svc.swarm_service_names ?? []
    const client = deps.swarm ? undefined : createAgentClient()
    try {
      const swarm = deps.swarm ?? swarmAgentFromGrpc(client!)
      await removeComposeSwarmServices(swarm, swarmNames, true)
      if (client && swarmNames.length > 0) {
        // Swarm acknowledges removal before its tasks leave the overlay.
        const { waitForAppContainersGone } = await import("../worker/swarm-runner.js")
        const { gone } = await waitForAppContainersGone({
          agent: client, appId: serviceId, serviceNames: swarmNames, kind: "service",
        })
        if (!gone) throw new Error("Service tasks still running")
      }
    } finally {
      client?.close()
    }
  }

  const containerIds = serviceRuntimeMode(svc) === "docker" ? svc.container_ids ?? [] : []
  for (const containerId of containerIds) {
    try {
      await agent.containerStop({ containerId, timeoutSeconds: 10 })
    } catch (err) {
      if (isNotFound(toAgentError(err))) continue
      // Docker can reject stop for an already stopped container.
      const state = await agent.inspectContainerHealth?.({ containerId })
      // A failed inspection also reports running=false, with an empty state.
      if (!state?.containerMissing && !(state?.running === false && state.state)) throw err
      log.warn({ err, containerId }, "container stop warning during delete")
    }
  }

  await removeServiceRoute(caddy, serviceId)

  return async () => {
    for (const containerId of containerIds) {
      try {
        await agent.containerRemove({ containerId, force: true, removeVolumes: true })
      } catch (err) {
        if (!isNotFound(toAgentError(err))) throw err
      }
    }
    try {
      await agent.servicePurge({
        serviceId,
        databaseId: "",
        volumeRoot: serviceVolumeRoot(svc),
        images: serviceImages(svc),
      })
    } catch (err) {
      if (toAgentError(err).code === GrpcStatus.UNIMPLEMENTED) throw new Error(COMPOSE_AGENT_TOO_OLD)
      throw err
    }
  }
}

export async function deleteService(
  deps: OrchestratorDeps,
  userId: string,
  serviceId: string
): Promise<void> {
  try {
    const eraseData = await removeServiceRuntime(deps, userId, serviceId)
    await eraseData()
  } catch (err) {
    // The service stays listed, in a state that allows another attempt.
    if ((err as { code?: string }).code !== "NOT_FOUND")
      await updateServiceStatus(deps.db, serviceId, "failed")
    throw err
  }
  await deps.db.delete(services).where(eq(services.id, serviceId))
  log.info({ serviceId }, "service deleted")
}
