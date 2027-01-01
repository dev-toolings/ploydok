// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "bun:test"
import {
  RAILPACK_FRONTEND,
  RAILPACK_VERSION,
  railpackPrepareArgs,
  railpackSecretsHash,
} from "../../src/worker/railpack"

describe("railpack dispatch", () => {
  it("pins the frontend image to the same Railpack version as the CLI", () => {
    expect(RAILPACK_FRONTEND).toBe(
      `ghcr.io/railwayapp/railpack-frontend:v${RAILPACK_VERSION}`
    )
  })

  it("builds a prepare command that writes a plan without invoking Docker", () => {
    const args = railpackPrepareArgs(
      {
        workspacePath: "/tmp/workspace",
        rootDir: "apps/api",
        installCmd: "bun install",
        buildCmd: "bun run build",
        startCmd: "bun run start",
        buildEnv: { NODE_ENV: "production" },
      },
      "/tmp/plan/railpack-plan.json",
      "/tmp/plan/railpack-info.json"
    )
    expect(args[0]).toBe("prepare")
    expect(args).toContain("/tmp/workspace/apps/api")
    expect(args).toContain("--plan-out")
    expect(args).toContain("/tmp/plan/railpack-plan.json")
    expect(args).toContain("RAILPACK_INSTALL_CMD=bun install")
    expect(args).toContain("RAILPACK_BUILD_CMD=bun run build")
    expect(args).toContain("RAILPACK_START_CMD=bun run start")
    expect(args).toContain("NODE_ENV=production")
    expect(args.join(" ")).not.toContain("docker")
  })

  it("hashes build secrets stably regardless of key order", () => {
    expect(railpackSecretsHash({ B: "2", A: "1" })).toBe(
      railpackSecretsHash({ A: "1", B: "2" })
    )
    expect(railpackSecretsHash({ A: "1" })).not.toBe(
      railpackSecretsHash({ A: "2" })
    )
  })
})
