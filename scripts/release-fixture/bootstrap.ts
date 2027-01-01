// SPDX-License-Identifier: AGPL-3.0-only
import { createHmac, randomBytes } from "node:crypto"
import { writeFile } from "node:fs/promises"

async function readInstalledSetupToken(): Promise<string> {
  const proc = Bun.spawn(
    ["sudo", "-n", "cat", "/var/lib/ploydok/secrets/setup-token"],
    { stdout: "pipe", stderr: "pipe" }
  )
  const [stdout, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    proc.exited,
  ])
  if (exitCode !== 0) {
    throw new Error("Could not read the installed setup token")
  }
  const token = stdout.trim()
  if (token.length < 16) {
    throw new Error("Installed setup token is missing or too short")
  }
  return token
}

// Each hosted run gets a new owner and the full set of single-use codes
// issued by the normal setup API. No previous session or code is replayed.
// Production installs lock /setup, so the fixture presents the installer token.
async function bootstrap() {
  const {
    RUNNER_TEMP,
    RUNNER_ENVIRONMENT,
    E2E_WEB_URL,
    E2E_API_URL,
    E2E_TEST_BACKUP_CODE,
    E2E_TEST_EMAIL,
  } = process.env
  if (
    RUNNER_ENVIRONMENT !== "github-hosted" ||
    !RUNNER_TEMP ||
    E2E_WEB_URL !== "http://localhost:8080" ||
    E2E_API_URL !== E2E_WEB_URL + "/api" ||
    !E2E_TEST_BACKUP_CODE ||
    !E2E_TEST_EMAIL?.endsWith(".test")
  ) {
    throw new Error("Expected a disposable loopback fixture")
  }

  // The protected value is a bootstrap seed on hosted runners. Only the
  // code actually returned by this candidate is passed to the browser.
  const password = createHmac("sha256", E2E_TEST_BACKUP_CODE)
    .update(randomBytes(32))
    .digest("hex")
  const token = await readInstalledSetupToken()
  const response = await fetch(E2E_API_URL + "/auth/setup/password", {
    method: "POST",
    headers: { "content-type": "application/json", origin: E2E_WEB_URL },
    redirect: "error",
    body: JSON.stringify({
      token,
      email: E2E_TEST_EMAIL,
      display_name: "Release probe",
      password,
    }),
  })
  if (response.status !== 200) {
    throw new Error("First-boot setup returned HTTP " + response.status)
  }
  const { backup_codes: codes } = (await response.json()) as {
    backup_codes?: string[]
  }
  if (!Array.isArray(codes) || codes.length < 2 || !codes[0]) {
    throw new Error("The new owner has no usable recovery codes")
  }
  await writeFile(RUNNER_TEMP + "/ploydok-gate/code", codes[0], {
    flag: "wx",
    mode: 0o600,
  })
}

await bootstrap()
