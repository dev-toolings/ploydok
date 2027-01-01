// SPDX-License-Identifier: AGPL-3.0-only
//
// Standalone blue/green containers. Apps run as Swarm services: these helpers
// only remove containers created by older versions.

import { eq, sql } from "drizzle-orm"
import type * as grpc from "@grpc/grpc-js"
import type {
  AgentClient,
  ContainerStopResponse,
  ContainerRemoveResponse,
} from "@ploydok/agent-proto"
import { apps } from "@ploydok/db"
import type { Db } from "@ploydok/db"
import { createAgentClient } from "../agent/client.js"
import { isNotFound, toAgentError } from "../agent/errors.js"
import { CaddyClient } from "../caddy/client.js"
import { removeAppRoutes } from "../domains/routing.js"
import { runtimeContainerNameCandidates } from "../services/runtime-containers.js"
import { workerLog } from "./logger.js"

/** Deleting an app stops it first. It must not look stopped, or running again
 * while its containers drain, before its row is gone. */
export const stoppedUnlessDeleting = sql<"stopped" | "deleting">`CASE WHEN ${apps.status} = 'deleting' THEN 'deleting' ELSE 'stopped' END`

const STOP_TIMEOUT_S = 10 // SIGKILL after N seconds when stopping

/**
 * Promisify a gRPC unary call.
 * The callback form is (error, response): we coerce `res` via `as` because
 * the @grpc/grpc-js typings use overloads that TypeScript cannot resolve here.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function grpcUnary<Res>(
  fn: (...args: any[]) => grpc.ClientUnaryCall,
  req: unknown
): Promise<Res> {
  return new Promise<Res>((resolve, reject) => {
    fn(req, (err: grpc.ServiceError | null, res: Res) => {
      if (err) reject(err)
      else resolve(res)
    })
  })
}

/**
 * Stop a container by name via the Agent and remove it (idempotent).
 *
 * Real failures (agent unavailable, validator denied, etc.) are logged at
 * `warn`: an orphan left running shows up as a bogus "Healthy" badge.
 * NotFound (already removed or never existed) stays at `debug`.
 *
 * `strict` rethrows a failed removal, for callers about to erase the data the
 * container may still be using. A failed stop alone is fine: removal is forced.
 */
export async function stopContainer(
  agent: InstanceType<typeof AgentClient>,
  name: string,
  strict = false
): Promise<void> {
  try {
    // container_stop requires container_id; container names work for Docker.
    await grpcUnary<ContainerStopResponse>(agent.containerStop.bind(agent), {
      containerId: name,
      timeoutSeconds: STOP_TIMEOUT_S,
    })
  } catch (err) {
    if (isNotFound(toAgentError(err))) {
      workerLog.debug(
        { name, err: errMsg(err) },
        "stopContainer: target already gone (stop)"
      )
    } else {
      workerLog.warn(
        { name, err: errMsg(err) },
        "stopContainer: stop failed: container may be left running"
      )
    }
  }
  try {
    await grpcUnary<ContainerRemoveResponse>(
      agent.containerRemove.bind(agent),
      { containerId: name, force: true, removeVolumes: false }
    )
  } catch (err) {
    if (isNotFound(toAgentError(err))) {
      workerLog.debug(
        { name, err: errMsg(err) },
        "stopContainer: target already gone (remove)"
      )
    } else {
      workerLog.warn(
        { name, err: errMsg(err) },
        "stopContainer: remove failed: orphan container will linger"
      )
      if (strict) throw err
    }
  }
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

async function stopContainerCandidates(
  agent: InstanceType<typeof AgentClient>,
  names: Array<string>,
  strict = false
): Promise<void> {
  for (const name of names) {
    await stopContainer(agent, name, strict)
  }
}

/**
 * Stop an app (both colors) and remove its Caddy routes.
 * Updates apps.status = 'stopped'.
 * `strict` fails when a container could not be removed.
 */
export async function stopApp(
  appId: string,
  db: Db,
  opts?: { agentSocketPath?: string; caddyBaseUrl?: string; strict?: boolean }
): Promise<void> {
  const appRows = await db
    .select({ id: apps.id, slug: apps.slug })
    .from(apps)
    .where(eq(apps.id, appId))
    .limit(1)
  const app = appRows[0]
  if (!app) throw new Error(`App not found: ${appId}`)

  const agent = createAgentClient(
    opts?.agentSocketPath ? { socketPath: opts.agentSocketPath } : {}
  )
  const caddyClient = new CaddyClient(opts?.caddyBaseUrl)

  try {
    const stops = await Promise.allSettled([
      stopContainerCandidates(
        agent,
        runtimeContainerNameCandidates(app, "blue"),
        opts?.strict
      ),
      stopContainerCandidates(
        agent,
        runtimeContainerNameCandidates(app, "green"),
        opts?.strict
      ),
    ])
    const failedStop = stops.find((stop) => stop.status === "rejected")
    if (opts?.strict && failedStop) throw failedStop.reason

    await removeAppRoutes(db, appId, caddyClient)

    await db
      .update(apps)
      .set({ status: stoppedUnlessDeleting, container_id: null, updated_at: new Date() })
      .where(eq(apps.id, appId))
  } finally {
    agent.close()
  }
}
