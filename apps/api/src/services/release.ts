// SPDX-License-Identifier: AGPL-3.0-only
//
// A release is what a build put online. Restart, rollback and route repair
// read it so that a setting saved for the next deployment never leaks into the
// running one.
import type { BuildRelease } from "@ploydok/db"
import { decryptField, encryptField } from "../github/app-credentials"

/** Vars that tell a repository app which deployment it runs, like VERCEL_*. */
export function platformEnv(
  appId: string,
  buildId: string,
  commitSha: string | null
): Record<string, string> {
  return {
    PLOYDOK_APP_ID: appId,
    PLOYDOK_BUILD_ID: buildId,
    PLOYDOK_COMMIT_SHA: commitSha ?? buildId,
  }
}

/** A Compose file can hold inline credentials: never store it readable. */
export async function sealComposeSource(source: string): Promise<string> {
  const { enc, nonce } = await encryptField(source)
  return `${nonce.toString("base64")}.${enc.toString("base64")}`
}

export async function openComposeSource(sealed: string): Promise<string> {
  const [nonce = "", enc = ""] = sealed.split(".")
  return decryptField(Buffer.from(enc, "base64"), Buffer.from(nonce, "base64"))
}

type ReleaseSettings = {
  runtime_port: number | null
  healthcheck_path: string | null
  healthcheck_port: number | null
  healthcheck_interval_s: number | null
  healthcheck_timeout_s: number | null
  healthcheck_retries: number | null
  healthcheck_start_period_s: number | null
}

export function captureRelease(
  app: ReleaseSettings,
  extra: Pick<
    BuildRelease,
    "composeSource" | "composeImages" | "staticRelease"
  > = {}
): BuildRelease {
  return {
    runtimePort: app.runtime_port,
    healthcheckPath: app.healthcheck_path,
    healthcheckPort: app.healthcheck_port,
    healthcheckIntervalS: app.healthcheck_interval_s,
    healthcheckTimeoutS: app.healthcheck_timeout_s,
    healthcheckRetries: app.healthcheck_retries,
    healthcheckStartPeriodS: app.healthcheck_start_period_s,
    ...extra,
  }
}

/** Settings to apply for a release; builds without a record use the app row. */
export function releaseSettings<T extends ReleaseSettings>(
  app: T,
  release: BuildRelease | null | undefined
): T {
  if (!release) return app
  return {
    ...app,
    runtime_port: release.runtimePort,
    healthcheck_path: release.healthcheckPath,
    healthcheck_port: release.healthcheckPort,
    healthcheck_interval_s: release.healthcheckIntervalS,
    healthcheck_timeout_s: release.healthcheckTimeoutS,
    healthcheck_retries: release.healthcheckRetries,
    healthcheck_start_period_s: release.healthcheckStartPeriodS,
  }
}
