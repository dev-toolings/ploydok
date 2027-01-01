// SPDX-License-Identifier: AGPL-3.0-only
/**
 * BuildKit wrapper.
 *
 * Invokes `buildctl` to build a Dockerfile and push the image to a registry.
 * Streams stderr line-by-line via the `onLog` callback.
 *
 * Local development can instead point `PLOYDOK_BUILDKIT_ADDR` at a Docker
 * buildx builder (`buildx://<name>`), the route Dokploy and Coolify take: the
 * Docker CLI drives BuildKit, so the host needs neither `buildctl` nor a
 * rootless daemon, which recent Ubuntu AppArmor policies refuse to start.
 */
import path from "node:path";
import os from "node:os";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { parseDockerfileArgs, requiredDockerfileArgs } from "@ploydok/shared";
import type { DockerfileArg } from "@ploydok/shared";
import { env } from "../env";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface BuildImageOptions {
  /** Absolute path to the build context directory. */
  contextDir: string;
  /** Absolute path to the Dockerfile (must reside within contextDir). */
  dockerfile: string;
  /** Full image reference including tag, e.g. `127.0.0.1:5000/app-abc123:sha`. */
  imageRef: string;
  /** Build args forwarded to the Dockerfile frontend. */
  buildArgs?: Record<string, string>;
  /**
   * Build secrets mounted via BuildKit `RUN --mount=type=secret,id=...`.
   * Keys the Dockerfile declares with `ARG` are also passed as build args.
   */
  buildSecrets?: Record<string, string>;
  /** Variables defined for the runtime phase only, never sent to the build. */
  runtimeOnlyEnvKeys?: readonly string[];
  /** Called for every log line emitted by buildctl on stdout/stderr. */
  onLog?: (line: string) => void;
  /** Cancels the active buildctl process on deploy cancellation/lease loss. */
  signal?: AbortSignal;
  /**
   * When set, BuildKit uses this Railpack frontend image instead of
   * dockerfile.v0. `dockerfile` is then the railpack-plan.json path.
   */
  railpackFrontend?: string;
  /** Railpack cache-key forwarded to the frontend. */
  cacheKey?: string;
  /** Hash of build secrets, used by the Railpack frontend to bust layers. */
  secretsHash?: string;
}

export interface BuildImageResult {
  /** OCI manifest digest from the image exporter, or `sha256:unknown`. */
  imageDigest: string;
  /** Wall-clock duration in milliseconds. */
  durationMs: number;
}

const BUILDX_SCHEME = "buildx://";
const FAILURE_TAIL_LINES = 200;
async function readDockerfileArgs(file: string): Promise<DockerfileArg[]> {
  try {
    return parseDockerfileArgs(await readFile(file, "utf8"));
  } catch {
    return [];
  }
}

/** Root cause of a failed BuildKit run, from its plain progress output. */
export function summarizeBuildFailure(lines: readonly string[]): string | null {
  const stripStep = (line: string) => line.replace(/^#\d+\s+(?:\d+\.\d+\s+)?/, "").trim();
  const errors = lines
    .map(stripStep)
    .filter((line) => /^ERROR:\s/.test(line))
    .map((line) =>
      line
        .replace(/^ERROR:\s+/, "")
        .replace(/^(?:failed to (?:build|solve):\s*)+/i, "")
    );
  const cause = errors.at(-1);
  if (!cause) return null;
  const location = lines.map(stripStep).find((line) => /^Dockerfile[^\s:]*:\d+$/.test(line));
  return location ? `${location}: ${cause}` : cause;
}

/** Builder name when the address selects Docker buildx, otherwise null. */
export function buildxBuilderName(addr: string): string | null {
  if (!addr.startsWith(BUILDX_SCHEME)) return null;
  const name = addr.slice(BUILDX_SCHEME.length);
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name)) {
    throw new Error(`invalid buildx builder name in ${addr}`);
  }
  return name;
}

// The API can accept deployments before Swarm publishes the rootless worker.
// Check the worker list, never retry a build that may have already pushed an image.
async function waitForBuildKitWorker(addr: string, opts: BuildImageOptions) {
  const deadline = AbortSignal.timeout(45_000); // Includes the agent's 30 s reconciliation cycle.
  const signal = opts.signal ? AbortSignal.any([opts.signal, deadline]) : deadline;
  let announced = false;
  try {
    while (true) {
      signal.throwIfAborted();
      const check = Bun.spawn(
        ["buildctl", "--addr", addr, "--timeout", "2", "debug", "workers",
          "--format", "{{range .}}{{println .ID}}{{end}}"],
        { stdout: "pipe", stderr: "pipe", signal },
      );
      const [code, workers, error] = await Promise.all([
        check.exited,
        new Response(check.stdout).text(),
        new Response(check.stderr).text(),
      ]);
      signal.throwIfAborted();
      if (code === 0 && workers.trim()) return;
      if (code !== 0 && !/\b(Unavailable|DeadlineExceeded)\b|context deadline exceeded/.test(error)) {
        throw new Error(`BuildKit worker check failed (exit ${code})`);
      }
      if (!announced) {
        opts.onLog?.("[build] waiting for BuildKit to report a worker");
        announced = true;
      }
      await delay(500, undefined, { signal });
    }
  } catch (error) {
    opts.signal?.throwIfAborted();
    if (deadline.aborted) throw new Error("BuildKit did not report a ready worker in time");
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Build a Docker image with BuildKit rootless and push it to the configured
 * local registry.
 *
 * Uses `buildctl` on PATH (installed inside the `moby/buildkit` image or the
 * host if buildkit-rootless is in use without a socket proxy).
 *
 * BuildKit socket: `PLOYDOK_BUILDKIT_ADDR` env var (default:
 * `docker-container://ploydok-buildkitd`).
 *
 * Layers are reused from the daemon's persistent cache, bounded by the GC
 * policy in buildkitd.toml. Exporting a second copy per app doubled the disk
 * usage and could take as long as the build itself.
 */
export async function buildImage(
  opts: BuildImageOptions
): Promise<BuildImageResult> {
  const addr = env.PLOYDOK_BUILDKIT_ADDR;

  // Resolve the Dockerfile directory (passed as --local dockerfile=<dir>).
  const dockerfileDir = path.dirname(opts.dockerfile);
  const dockerfileName = path.basename(opts.dockerfile);

  const builder = buildxBuilderName(addr);
  if (addr.startsWith("tcp://")) await waitForBuildKitWorker(addr, opts);

  const declaredArgs = opts.railpackFrontend
    ? []
    : await readDockerfileArgs(opts.dockerfile);
  const buildArgs: Record<string, string> = {};
  for (const { name } of declaredArgs) {
    const value = opts.buildSecrets?.[name];
    if (value !== undefined) buildArgs[name] = value;
  }
  Object.assign(buildArgs, opts.buildArgs);
  if (opts.railpackFrontend) {
    if (opts.cacheKey) buildArgs["cache-key"] = opts.cacheKey;
    if (opts.secretsHash) buildArgs["secrets-hash"] = opts.secretsHash;
  }
  const missingArgs = requiredDockerfileArgs(declaredArgs).filter(
    (name) => !buildArgs[name]
  );
  if (Object.keys(buildArgs).length > 0) {
    opts.onLog?.(`[build] build args: ${Object.keys(buildArgs).join(", ")}`);
  }
  const runtimeOnly = new Set(opts.runtimeOnlyEnvKeys ?? []);
  const runtimeOnlyArgs = missingArgs.filter((name) => runtimeOnly.has(name));
  const undefinedArgs = missingArgs.filter((name) => !runtimeOnly.has(name));
  const missingHint = [
    undefinedArgs.length > 0
      ? `no value for build args ${undefinedArgs.join(", ")}`
      : null,
    runtimeOnlyArgs.length > 0
      ? `${runtimeOnlyArgs.join(", ")} defined for the runtime phase only, set the phase to build or both`
      : null,
  ]
    .filter(Boolean)
    .join("; ");
  if (missingHint) {
    opts.onLog?.(
      `[build] WARNING: ${missingHint}${undefinedArgs.length > 0 ? "; define them in the app environment variables" : ""}`
    );
  }
  // buildctl creates $HOME/.docker for registry auth; in production HOME is a
  // read-only root, so give it a throwaway config under the writable /tmp.
  const dockerConfigDir =
    !builder && !process.env["DOCKER_CONFIG"]
      ? await mkdtemp(path.join(os.tmpdir(), "ploydok-docker-config-"))
      : null;

  const args = builder
    ? [
        "buildx",
        "build",
        "--builder",
        builder,
        ...(opts.railpackFrontend
          ? ["--build-arg", `BUILDKIT_SYNTAX=${opts.railpackFrontend}`]
          : []),
        "--file",
        opts.dockerfile,
        "--tag",
        opts.imageRef,
        "--push",
        // Keep a single-platform manifest, like the buildctl path.
        "--provenance=false",
        "--progress",
        "plain",
      ]
    : [
        "--addr",
        addr,
        "build",
        "--frontend",
        opts.railpackFrontend ? "gateway.v0" : "dockerfile.v0",
        ...(opts.railpackFrontend
          ? ["--opt", `source=${opts.railpackFrontend}`]
          : []),
        "--opt",
        `filename=${dockerfileName}`,
        "--local",
        `context=${opts.contextDir}`,
        "--local",
        `dockerfile=${dockerfileDir}`,
        "--output",
        `type=image,name=${opts.imageRef},push=true`,
        "--progress",
        "plain",
      ];

  for (const [key, value] of Object.entries(buildArgs)) {
    if (builder) args.push("--build-arg", `${key}=${value}`);
    else args.push("--opt", `build-arg:${key}=${value}`);
  }

  let secretDir: string | null = null;
  let metadataDir: string | null = null;
  try {
    // Both clients log layer and cache digests before pushing the manifest.
    metadataDir = await mkdtemp(path.join(os.tmpdir(), "ploydok-build-meta-"));
    const metadataFile = path.join(metadataDir, "meta.json");
    args.push("--metadata-file", metadataFile);

    if (opts.buildSecrets && Object.keys(opts.buildSecrets).length > 0) {
      secretDir = await mkdtemp(
        path.join(os.tmpdir(), "ploydok-buildkit-secrets-")
      );
      for (const [key, value] of Object.entries(opts.buildSecrets)) {
        const secretPath = path.join(secretDir, key);
        await writeFile(secretPath, value, { mode: 0o600 });
        args.push("--secret", `id=${key},src=${secretPath}`);
      }
    }

    const startMs = Date.now();

    // buildx takes the build context as its last positional argument.
    if (builder) args.push(opts.contextDir);

    const proc = Bun.spawn([builder ? "docker" : "buildctl", ...args], {
      stdout: "pipe",
      stderr: "pipe",
      ...(dockerConfigDir
        ? { env: { ...process.env, DOCKER_CONFIG: dockerConfigDir } }
        : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });

    const tail: string[] = [];
    const remember = (line: string) => {
      tail.push(line);
      if (tail.length > FAILURE_TAIL_LINES) tail.shift();
    };

    async function pipeLines(
      stream: ReadableStream<Uint8Array>
    ): Promise<void> {
      const reader = stream.getReader();
      const dec = new TextDecoder();
      let buf = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i: number;
        while ((i = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          remember(line);
          opts.onLog?.(line);
        }
      }
      // Flush remaining content without trailing newline.
      if (buf) {
        remember(buf);
        opts.onLog?.(buf);
      }
    }

    await Promise.all([
      pipeLines(proc.stdout as ReadableStream<Uint8Array>),
      pipeLines(proc.stderr as ReadableStream<Uint8Array>),
    ]);

    const code = await proc.exited;
    const durationMs = Date.now() - startMs;

    if (code !== 0) {
      const cause = summarizeBuildFailure(tail);
      const hint = missingHint ? ` (${missingHint})` : "";
      throw new Error(
        `${builder ? "docker buildx" : "buildctl"} failed (exit ${code})${
          cause ? `: ${cause}` : ` for image ${opts.imageRef}`
        }${hint}`
      );
    }

    const imageDigest = (await readImageDigest(metadataFile)) ?? "sha256:unknown";
    return { imageDigest, durationMs };
  } finally {
    if (secretDir) {
      await rm(secretDir, { recursive: true, force: true });
    }
    if (metadataDir) {
      await rm(metadataDir, { recursive: true, force: true });
    }
    if (dockerConfigDir) {
      await rm(dockerConfigDir, { recursive: true, force: true });
    }
  }
}

async function readImageDigest(file: string): Promise<string | null> {
  try {
    const metadata = JSON.parse(await readFile(file, "utf8")) as {
      "containerimage.digest"?: unknown;
    };
    const digest = metadata["containerimage.digest"];
    return typeof digest === "string" && /^sha256:[a-f0-9]{64}$/.test(digest)
      ? digest
      : null;
  } catch {
    return null;
  }
}
