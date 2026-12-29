// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Unit tests for buildImage().
 *
 * buildctl is not available in the test environment, so we mock
 * `Bun.spawn` via a spy to test the command construction, log streaming,
 * digest parsing, and error handling without actually running BuildKit.
 */
import { describe, it, expect, beforeEach, afterEach, spyOn } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Build a fake process that yields the given stdout/stderr lines and exits. */
function fakeBunProcess(opts: {
  stdoutLines?: string[];
  stderrLines?: string[];
  exitCode?: number;
}) {
  const stdoutText = (opts.stdoutLines ?? []).join("\n") + (opts.stdoutLines?.length ? "\n" : "");
  const stderrText = (opts.stderrLines ?? []).join("\n") + (opts.stderrLines?.length ? "\n" : "");
  const enc = new TextEncoder();

  function makeStream(text: string): ReadableStream<Uint8Array> {
    return new ReadableStream({
      start(controller) {
        if (text) controller.enqueue(enc.encode(text));
        controller.close();
      },
    });
  }

  return {
    stdout: makeStream(stdoutText),
    stderr: makeStream(stderrText),
    exited: Promise.resolve(opts.exitCode ?? 0),
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("buildImage", () => {
  let tmpDir: string;
  let spawnSpy: ReturnType<typeof spyOn>;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "ploydok-buildkit-test-"));
  });

  afterEach(async () => {
    spawnSpy?.mockRestore?.();
    await rm(tmpDir, { recursive: true, force: true });
  });

  async function managedBuild(onLog?: (line: string) => void, signal?: AbortSignal) {
    const { buildImage } = await import("./buildkit");
    const env = (await import("../env")).env as { PLOYDOK_BUILDKIT_ADDR: string };
    const previous = env.PLOYDOK_BUILDKIT_ADDR;
    env.PLOYDOK_BUILDKIT_ADDR = "tcp://buildkitd:1234";
    try {
      return await buildImage({
        contextDir: tmpDir,
        dockerfile: path.join(tmpDir, "Dockerfile"),
        imageRef: "127.0.0.1:5000/app-boot:sha",
        cacheDir: path.join(tmpDir, "cache"),
        ...(onLog ? { onLog } : {}),
        ...(signal ? { signal } : {}),
      });
    } finally {
      env.PLOYDOK_BUILDKIT_ADDR = previous;
    }
  }

  const proc = (opts: Parameters<typeof fakeBunProcess>[0]) =>
    fakeBunProcess(opts) as ReturnType<typeof Bun.spawn>;

  it("submits a build once, only after the installed daemon reports a worker", async () => {
    spawnSpy = spyOn(Bun, "spawn")
      .mockReturnValueOnce(proc({ exitCode: 1, stderrLines: ["Unavailable: lookup buildkitd"] }))
      .mockReturnValueOnce(proc({ stdoutLines: [" "] }))
      .mockReturnValueOnce(proc({ stdoutLines: ["worker-id"] }))
      .mockReturnValueOnce(proc({}));
    const log: string[] = [];
    await managedBuild((line) => log.push(line));
    expect(spawnSpy).toHaveBeenCalledTimes(4);
    for (const [command] of spawnSpy.mock.calls.slice(0, 3)) {
      expect(command).toContain("workers");
      expect(command).not.toContain("build");
    }
    expect(spawnSpy.mock.calls[3]![0]).toContain("build");
    expect(log.filter((line) => line.includes("waiting for BuildKit"))).toHaveLength(1);
  });

  it("does not resubmit a build if the worker disconnects after dispatch", async () => {
    spawnSpy = spyOn(Bun, "spawn")
      .mockReturnValueOnce(proc({ stdoutLines: ["worker-id"] }))
      .mockReturnValueOnce(proc({ exitCode: 1, stderrLines: ["Unavailable: transport closed"] }));
    await expect(managedBuild()).rejects.toThrow(/buildctl failed \(exit 1\)/);
    expect(spawnSpy).toHaveBeenCalledTimes(2);
    expect(spawnSpy.mock.calls[1]![0]).toContain("build");
  });

  it("honours cancellation while waiting without launching the build", async () => {
    const controller = new AbortController();
    spawnSpy = spyOn(Bun, "spawn").mockReturnValue(proc({}));
    await expect(managedBuild(() => controller.abort(new Error("lease lost")), controller.signal))
      .rejects.toThrow("lease lost");
    expect(spawnSpy).toHaveBeenCalledTimes(1);
    expect(spawnSpy.mock.calls[0]![0]).toContain("workers");
  });

  it("fails permanent probe errors without retrying or leaking daemon output", async () => {
    spawnSpy = spyOn(Bun, "spawn").mockReturnValue(
      proc({ exitCode: 1, stderrLines: ["PermissionDenied: private detail"] }),
    );
    await expect(managedBuild()).rejects.toThrow(/^BuildKit worker check failed \(exit 1\)$/);
    expect(spawnSpy).toHaveBeenCalledTimes(1);
  });

  it("returns the buildctl manifest digest even when a cached layer is logged first", async () => {
    const controller = new AbortController();
    const manifest = "sha256:" + "a".repeat(64);
    const layer = "sha256:" + "b".repeat(64);
    spawnSpy = spyOn(Bun, "spawn").mockImplementation(((cmd: string[]) => {
      const index = cmd.indexOf("--metadata-file");
      if (index >= 0) {
        writeFileSync(cmd[index + 1]!, JSON.stringify({ "containerimage.digest": manifest }));
      }
      return fakeBunProcess({
        stderrLines: [
          "#4 extracting " + layer,
          "#5 pushing manifest for 127.0.0.1:5000/app-abc:sha@" + manifest,
        ],
      });
    }) as unknown as typeof Bun.spawn);

    const { buildImage } = await import("./buildkit");

    const result = await buildImage({
      contextDir: tmpDir,
      dockerfile: path.join(tmpDir, "Dockerfile"),
      imageRef: "127.0.0.1:5000/app-abc:sha",
      cacheDir: path.join(tmpDir, "cache"),
      signal: controller.signal,
    });

    expect(spawnSpy).toHaveBeenCalledTimes(1);
    const spawnMock = spawnSpy as unknown as { mock: { calls: Array<[string[], object]> } };
    const firstCall = spawnMock.mock.calls[0];
    expect(firstCall).toBeDefined();
    const cmd = firstCall![0];
    expect(firstCall![1]).toMatchObject({ signal: controller.signal });
    expect(cmd[0]).toBe("buildctl");
    expect(cmd).toContain("build");
    expect(cmd).toContain("--frontend");
    expect(cmd).toContain("dockerfile.v0");
    expect(cmd).toContain("--output");
    // Check push=true is in the output option
    const outputIdx = cmd.indexOf("--output");
    expect(cmd[outputIdx + 1]).toContain("push=true");
    expect(cmd[outputIdx + 1]).toContain("127.0.0.1:5000/app-abc:sha");

    expect(result.imageDigest).toBe(manifest);
    expect(cmd).toContain("--metadata-file");
    const metadata = cmd[cmd.indexOf("--metadata-file") + 1]!;
    expect(existsSync(path.dirname(metadata))).toBe(false);
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("builds through Docker buildx when the address names a builder", async () => {
    const digest =
      "sha256:1111111111111111111111111111111111111111111111111111111111111111";
    spawnSpy = spyOn(Bun, "spawn").mockImplementation(((cmd: string[]) => {
      const metadata = cmd[cmd.indexOf("--metadata-file") + 1]!;
      writeFileSync(metadata, JSON.stringify({ "containerimage.digest": digest }));
      return fakeBunProcess({
        stderrLines: [
          "#9 exporting manifest sha256:2222222222222222222222222222222222222222222222222222222222222222",
        ],
      });
    }) as unknown as typeof Bun.spawn);

    // env is typed read-only; tests swap the address and restore it.
    const env = (await import("../env")).env as { PLOYDOK_BUILDKIT_ADDR: string };
    const previous = env.PLOYDOK_BUILDKIT_ADDR;
    env.PLOYDOK_BUILDKIT_ADDR = "buildx://ploydok-dev";
    try {
      const { buildImage } = await import("./buildkit");
      const result = await buildImage({
        contextDir: tmpDir,
        dockerfile: path.join(tmpDir, "Dockerfile"),
        imageRef: "127.0.0.1:5000/app-abc:sha",
        cacheDir: path.join(tmpDir, "cache"),
        buildArgs: { NODE_ENV: "production" },
      });

      const spawnMock = spawnSpy as unknown as {
        mock: { calls: Array<[string[], object]> };
      };
      const cmd = spawnMock.mock.calls[0]![0];
      expect(cmd.slice(0, 5)).toEqual([
        "docker",
        "buildx",
        "build",
        "--builder",
        "ploydok-dev",
      ]);
      expect(cmd).toContain("--push");
      expect(cmd[cmd.indexOf("--tag") + 1]).toBe("127.0.0.1:5000/app-abc:sha");
      expect(cmd[cmd.indexOf("--build-arg") + 1]).toBe("NODE_ENV=production");
      expect(cmd.at(-1)).toBe(tmpDir);
      expect(result.imageDigest).toBe(digest);
    } finally {
      env.PLOYDOK_BUILDKIT_ADDR = previous;
    }
  });

  it("streams all log lines via onLog callback", async () => {
    const lines = [
      "#1 [internal] load build definition",
      "#2 [1/3] FROM node:20",
      "#3 [2/3] RUN npm install",
    ];
    spawnSpy = spyOn(Bun, "spawn").mockReturnValue(
      fakeBunProcess({ stderrLines: lines }) as ReturnType<typeof Bun.spawn>,
    );

    const { buildImage } = await import("./buildkit");
    const captured: string[] = [];

    await buildImage({
      contextDir: tmpDir,
      dockerfile: path.join(tmpDir, "Dockerfile"),
      imageRef: "127.0.0.1:5000/app-test:latest",
      cacheDir: path.join(tmpDir, "cache"),
      onLog: (line) => captured.push(line),
    });

    for (const line of lines) {
      expect(captured).toContain(line);
    }
  });

  it("throws if buildctl exits with non-zero code", async () => {
    spawnSpy = spyOn(Bun, "spawn").mockReturnValue(
      fakeBunProcess({
        stderrLines: ["Error: failed to solve: failed to fetch"],
        exitCode: 1,
      }) as ReturnType<typeof Bun.spawn>,
    );

    const { buildImage } = await import("./buildkit");

    await expect(
      buildImage({
        contextDir: tmpDir,
        dockerfile: path.join(tmpDir, "Dockerfile"),
        imageRef: "127.0.0.1:5000/app-fail:sha",
        cacheDir: path.join(tmpDir, "cache"),
      }),
    ).rejects.toThrow(/buildctl failed \(exit 1\)/);
  });

  it("never substitutes a layer hash for missing exporter metadata", async () => {
    spawnSpy = spyOn(Bun, "spawn").mockReturnValue(
      fakeBunProcess({
        stderrLines: ["#7 writing layer sha256:" + "c".repeat(64)],
      }) as ReturnType<typeof Bun.spawn>,
    );

    const { buildImage } = await import("./buildkit");

    const result = await buildImage({
      contextDir: tmpDir,
      dockerfile: path.join(tmpDir, "Dockerfile"),
      imageRef: "127.0.0.1:5000/app-nodigest:sha",
      cacheDir: path.join(tmpDir, "cache"),
    });

    expect(result.imageDigest).toBe("sha256:unknown");
  });

  it("creates cacheDir if it does not exist", async () => {
    const cacheDir = path.join(tmpDir, "nested", "cache");
    spawnSpy = spyOn(Bun, "spawn").mockReturnValue(
      fakeBunProcess({}) as ReturnType<typeof Bun.spawn>,
    );

    const { buildImage } = await import("./buildkit");

    // Should not throw even though nested/cache doesn't exist yet.
    await buildImage({
      contextDir: tmpDir,
      dockerfile: path.join(tmpDir, "Dockerfile"),
      imageRef: "127.0.0.1:5000/app-cache:sha",
      cacheDir,
    });

    const { stat } = await import("node:fs/promises");
    const s = await stat(cacheDir);
    expect(s.isDirectory()).toBe(true);
  });

  for (const [addr, exportFlag, importFlag] of [
    ["docker-container://ploydok-buildkitd", "--export-cache", "--import-cache"],
    ["buildx://ploydok-dev", "--cache-to", "--cache-from"],
  ] as const) {
    for (const warm of [false, true]) {
      it(`${addr} exports and ${warm ? "imports an indexed cache" : "skips an empty cache"}`, async () => {
        const cacheDir = path.join(tmpDir, "cache");
        await mkdir(cacheDir);
        if (warm) writeFileSync(path.join(cacheDir, "index.json"), "{}");

        spawnSpy = spyOn(Bun, "spawn").mockReturnValue(
          fakeBunProcess({}) as ReturnType<typeof Bun.spawn>,
        );
        const { buildImage } = await import("./buildkit");
        const env = (await import("../env")).env as { PLOYDOK_BUILDKIT_ADDR: string };
        const previous = env.PLOYDOK_BUILDKIT_ADDR;
        env.PLOYDOK_BUILDKIT_ADDR = addr;
        try {
          await buildImage({
            contextDir: tmpDir,
            dockerfile: path.join(tmpDir, "Dockerfile"),
            imageRef: "127.0.0.1:5000/app-cache:sha",
            cacheDir,
          });
        } finally {
          env.PLOYDOK_BUILDKIT_ADDR = previous;
        }

        const cmd = spawnSpy.mock.calls[0]![0] as string[];
        expect(cmd).toContain(exportFlag);
        expect(cmd[cmd.indexOf(exportFlag) + 1]).toBe(`type=local,dest=${cacheDir},mode=max`);
        expect(cmd.includes(importFlag)).toBe(warm);
        if (warm) {
          expect(cmd[cmd.indexOf(importFlag) + 1]).toBe(`type=local,src=${cacheDir}`);
        } else {
          expect(cmd).not.toContain(`type=local,src=${cacheDir}`);
        }
      });
    }
  }

  it("forwards build args and BuildKit secrets", async () => {
    spawnSpy = spyOn(Bun, "spawn").mockReturnValue(
      fakeBunProcess({}) as ReturnType<typeof Bun.spawn>,
    );

    const { buildImage } = await import("./buildkit");

    await buildImage({
      contextDir: tmpDir,
      dockerfile: path.join(tmpDir, "Dockerfile"),
      imageRef: "127.0.0.1:5000/app-build-env:sha",
      cacheDir: path.join(tmpDir, "cache"),
      buildArgs: { NEXT_PUBLIC_API_URL: "https://api.example.com" },
      buildSecrets: { INTERNAL_TOKEN: "super-secret" },
    });

    const spawnMock = spawnSpy as unknown as { mock: { calls: Array<[string[]]> } };
    const cmd = spawnMock.mock.calls[0]![0];
    expect(cmd).toContain("--opt");
    expect(cmd).toContain("build-arg:NEXT_PUBLIC_API_URL=https://api.example.com");
    expect(cmd).toContain("--secret");
    const secretIdx = cmd.indexOf("--secret");
    expect(cmd[secretIdx + 1]).toContain("id=INTERNAL_TOKEN,src=");
  });
  it("passes env values for Dockerfile ARGs and explains a failed RUN", async () => {
    writeFileSync(
      path.join(tmpDir, "Dockerfile"),
      [
        "ARG NODE_IMAGE=node:22",
        "FROM ${NODE_IMAGE} AS build",
        "ARG SITE_URL",
        "ARG TARGETARCH",
        "ARG API_ORIGIN \\",
        "    PUBLIC_KEY",
        'RUN test -n "$SITE_URL" && bun run build',
      ].join("\n"),
    );
    spawnSpy = spyOn(Bun, "spawn").mockReturnValue(
      fakeBunProcess({
        stderrLines: [
          '#20 ERROR: process "/bin/sh -c test -n \\"$SITE_URL\\" && bun run build" did not complete successfully: exit code: 1',
          "WARNING: local cache import at /tmp/cache not found",
          "Dockerfile:18",
          '>>> RUN test -n "$SITE_URL" && bun run build',
          'ERROR: failed to build: failed to solve: process "/bin/sh -c test -n \\"$SITE_URL\\" && bun run build" did not complete successfully: exit code: 1',
        ],
        exitCode: 1,
      }) as ReturnType<typeof Bun.spawn>,
    );
    const logs: string[] = [];

    const { buildImage } = await import("./buildkit");

    await expect(
      buildImage({
        contextDir: tmpDir,
        dockerfile: path.join(tmpDir, "Dockerfile"),
        imageRef: "127.0.0.1:5000/app-args:sha",
        cacheDir: path.join(tmpDir, "cache"),
        buildSecrets: { API_ORIGIN: "https://api.example.com", OTHER: "x" },
        runtimeOnlyEnvKeys: ["PUBLIC_KEY"],
        onLog: (line) => logs.push(line),
      }),
    ).rejects.toThrow(
      'buildctl failed (exit 1): Dockerfile:18: process "/bin/sh -c test -n \\"$SITE_URL\\" && bun run build" did not complete successfully: exit code: 1 (no value for build args SITE_URL; PUBLIC_KEY defined for the runtime phase only, set the phase to build or both)',
    );

    const spawnMock = spawnSpy as unknown as { mock: { calls: Array<[string[]]> } };
    const cmd = spawnMock.mock.calls[0]![0];
    expect(cmd).toContain("build-arg:API_ORIGIN=https://api.example.com");
    expect(cmd.some((arg) => arg.startsWith("build-arg:OTHER"))).toBe(false);
    expect(logs).toContain(
      "[build] WARNING: no value for build args SITE_URL; PUBLIC_KEY defined for the runtime phase only, set the phase to build or both; define them in the app environment variables",
    );
  });

  it("gives buildctl a writable docker config outside HOME", async () => {
    const previous = process.env["DOCKER_CONFIG"];
    delete process.env["DOCKER_CONFIG"];
    spawnSpy = spyOn(Bun, "spawn").mockReturnValue(
      fakeBunProcess({}) as ReturnType<typeof Bun.spawn>,
    );

    const { buildImage } = await import("./buildkit");

    try {
      await buildImage({
        contextDir: tmpDir,
        dockerfile: path.join(tmpDir, "Dockerfile"),
        imageRef: "127.0.0.1:5000/app-docker-config:sha",
        cacheDir: path.join(tmpDir, "cache"),
      });
    } finally {
      if (previous !== undefined) process.env["DOCKER_CONFIG"] = previous;
    }

    const spawnMock = spawnSpy as unknown as {
      mock: { calls: Array<[string[], { env?: Record<string, string> }]> };
    };
    const dockerConfig = spawnMock.mock.calls[0]![1].env?.["DOCKER_CONFIG"];
    expect(dockerConfig).toStartWith(path.join(os.tmpdir(), "ploydok-docker-config-"));
    expect(existsSync(dockerConfig!)).toBe(false);
  });
});
