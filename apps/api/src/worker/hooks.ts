// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Deploy hooks run as the container command, after image initialization.
 *
 * Pre-deploy failure → throw (abort deploy, mark failed).
 * Post-deploy failure → caller catches and marks build `succeeded_with_warning`
 *                       without rolling back.
 */
import { ephemeralContainerName } from "../services/runtime-containers.js"
import type { Agent } from "../agent/index.js"
import { logBus } from "./log-bus.js"
import { workerLog } from "./logger.js"
import { ensureProjectNetwork } from "../services/projects.js"
import type { Db } from "@ploydok/db"

const log = workerLog.child({ module: "hooks" })

// The agent keeps an image ENTRYPOINT that runs its arguments and replaces any
// other for containers labelled `ploydok.kind=hook`. An older agent keeps them
// all, so the application can start instead of the hook.
const NOT_STARTED =
  "hook command did not start: the image entrypoint did not run it; update the Ploydok agent if the entrypoint is the application itself"

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export class HookFailedError extends Error {
  constructor(
    public readonly phase: "pre" | "post",
    public readonly exitCode: number,
  ) {
    super(`${phase}_deploy hook failed with exit code ${exitCode}`)
    this.name = "HookFailedError"
  }
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface RunHookOptions extends HookContext {
  /** Shell command string (passed to sh -c). */
  hookCmd: string
  /** Timeout in seconds before the hook container is force-removed. */
  timeoutS: number
  phase: "pre" | "post"
}

export async function runHook(opts: RunHookOptions): Promise<void> {
  const { db, agent, appId, ownerId, projectId, imageRef, env, hookCmd, timeoutS, buildId, phase } = opts

  const hookLog = log.child({ appId, buildId, phase })
  hookLog.info({ timeoutS }, "running deploy hook")

  const sink = opts.onLog ?? ((line: string) => logBus.publish(`build:${buildId}`, line))
  const publish = (line: string) => sink(`[hook:${phase}] ${line}`)
  const sensitive = [hookCmd, ...Object.values(env)]
    .flatMap(value => value.split("\n"))
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
    // A numeric configuration flag must not mask every digit in a version.
    .map(value => /^\d{1,3}$/.test(value) ? new RegExp(`(?<!\\d)${value}(?!\\d)`, "g") : value)
  const redact = (line: string) => sensitive.reduce<string>(
    (text, value) => text.replaceAll(value, "[REDACTED]"), line,
  )

  // Resolve network (same project network as the app)
  const networkName = await ensureProjectNetwork(db, projectId, agent)

  const containerName = ephemeralContainerName(`hook-${phase}`, appId)

  // An entrypoint may ignore CMD and exit successfully. Require a per-run
  // acknowledgement from our shell before accepting a zero exit status.
  const marker = `ploydok-hook-${crypto.randomUUID()}`
  let containerId: string
  try {
    const res = await agent.containerCreate({
      name: containerName,
      image: imageRef,
      env,
      command: ["sh", "-c", 'printf "\\n%s\\n" "$0"; exec sh -c "$1"', marker, hookCmd],
      networks: [networkName],
      network: networkName,
      volumes: [],
      ports: [],
      restartPolicy: "no",
      resourceLimits: { cpu: 0.5, memoryBytes: 256 * 1024 * 1024, pidsLimit: 100 },
      labels: {
        "ploydok.kind": "hook",
        "ploydok.app_id": appId,
        "ploydok.owner_id": ownerId,
        "ploydok.hook_phase": phase,
      },
      user: "",
    })
    containerId = res.containerId
  } catch (err) {
    throw new Error(`Failed to create ${phase}_deploy hook container`, { cause: err })
  }

  let exitCode: number
  try {
    await agent.containerStart({ containerId })
    const logs = agent.containerLogs({
      containerId, follow: true, sinceUnix: 0, tail: 0,
    })[Symbol.asyncIterator]()
    let started = false
    const follow = async () => {
      while (true) {
        const entry = await logs.next()
        if (entry.done) return
        const { stream, line } = entry.value
        if (stream === "stdout" && line === marker) {
          started = true
          continue
        }
        if (line) publish(`${stream === "stderr" ? "[stderr] " : ""}${redact(line)}`)
      }
    }

    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(
        `${phase}_deploy hook timed out after ${timeoutS}s${started ? "" : ` (${NOT_STARTED})`}`,
      )), timeoutS * 1000)
    })
    try {
      await Promise.race([follow(), deadline])
      const result = await Promise.race([agent.inspectContainerHealth({ containerId }), deadline])
      if (result.containerMissing) throw new Error("hook container disappeared")
      if (result.state !== "exited" || result.running !== false ||
          result.exitCode === undefined || !Number.isInteger(result.exitCode) || result.exitCode < 0) {
        throw new Error("hook container ended without a terminal exit code")
      }
      exitCode = result.exitCode
      if (!started && exitCode === 0) throw new Error(NOT_STARTED)
      publish(`exited with code ${exitCode}`)
    } finally {
      clearTimeout(timer)
      await logs.return?.()
    }
  } catch (err) {
    const message = redact(err instanceof Error ? err.message : String(err))
    publish(message)
    throw new Error(message, { cause: err })
  } finally {
    try {
      await agent.containerStop({ containerId, timeoutSeconds: 2 })
    } catch {
      // Already stopped or start failed; still attempt removal.
    }
    await safeRemove(agent, containerId, hookLog)
  }

  if (exitCode !== 0) {
    hookLog.warn({ exitCode, phase }, "hook failed")
    throw new HookFailedError(phase, exitCode)
  }

  hookLog.info({ exitCode }, `${phase}_deploy hook succeeded`)
}

async function safeRemove(
  agent: Agent,
  containerId: string,
  logger: typeof workerLog,
): Promise<void> {
  try {
    await agent.containerRemove({ containerId, force: true, removeVolumes: false })
  } catch (err) {
    logger.warn({ err, containerId }, "failed to remove hook container (non-fatal)")
  }
}

// ---------------------------------------------------------------------------
// Convenience wrappers called from deploy.ts
// ---------------------------------------------------------------------------

export interface HookContext {
  db: Db
  agent: Agent
  appId: string
  ownerId: string
  projectId: string
  imageRef: string
  env: Record<string, string>
  buildId: string
  onLog?: (line: string) => void
}

/**
 * Run the pre-deploy hook. Throws HookFailedError on non-zero exit.
 */
export async function runPreDeployHook(
  ctx: HookContext,
  hookCmd: string,
  timeoutS: number,
): Promise<void> {
  await runHook({ ...ctx, hookCmd, timeoutS, phase: "pre" })
}

/**
 * Run the post-deploy hook. Never throws. Returns { ok, error? }.
 * Build is already succeeded; failure only sets `succeeded_with_warning`.
 */
export async function runPostDeployHook(
  ctx: HookContext,
  hookCmd: string,
  timeoutS: number,
): Promise<{ ok: boolean; error?: string }> {
  try {
    await runHook({ ...ctx, hookCmd, timeoutS, phase: "post" })
    return { ok: true }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { ok: false, error: msg }
  }
}
