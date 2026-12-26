// SPDX-License-Identifier: AGPL-3.0-only
// Run via stdin in the signed API container at /app/apps/api, never as an
// HTTP endpoint. Relative imports also resolve in the checkout for tsc.
import { randomBytes } from "node:crypto"
import { createDb, users } from "../../packages/db/src"
import {
  getGitLabConfig,
  saveGitLabConfig,
  upsertGitLabTokens,
} from "../../packages/db/src/queries/gitlab"
import { encryptField } from "../../apps/api/src/github/app-credentials"
import { env } from "../../apps/api/src/env"

async function connect() {
  const {
    CI_GITLAB_READ_TOKEN: token,
    E2E_GITLAB_REPO_FULL_NAME,
    E2E_GITLAB_PROJECT_ID,
    E2E_TEST_EMAIL,
    E2E_EXPECTED_PLATFORM_VERSION,
    PLOYDOK_BUILD_VERSION,
  } = process.env
  if (
    !token ||
    !E2E_GITLAB_REPO_FULL_NAME ||
    !E2E_GITLAB_PROJECT_ID ||
    !E2E_TEST_EMAIL?.endsWith(".test") ||
    env.WEB_ORIGIN !== "http://localhost:8080" ||
    !E2E_EXPECTED_PLATFORM_VERSION?.startsWith("candidate-") ||
    PLOYDOK_BUILD_VERSION !== E2E_EXPECTED_PLATFORM_VERSION
  ) {
    throw new Error("Wrong fixture")
  }

  const url = "https://gitlab.com"
  // Importing the application provider here also starts the queue clients.
  // Keep this one-shot preflight independent of background workers.
  const options = {
    headers: { Authorization: "Bearer " + token },
    redirect: "error" as const,
  }
  const list = await fetch(
    url + "/api/v4/projects?membership=true&simple=true",
    options
  )
  if (!list.ok) throw new Error("Cannot list GitLab membership")
  const repos = (await list.json()) as Array<{
    id: number
    visibility: string
    path_with_namespace: string
  }>
  const project = repos[0]
  if (
    list.headers.get("x-next-page") ||
    repos.length !== 1 ||
    project?.visibility !== "private" ||
    String(project.id) !== E2E_GITLAB_PROJECT_ID ||
    project.path_with_namespace !== E2E_GITLAB_REPO_FULL_NAME
  ) {
    throw new Error("Unexpected GitLab project access")
  }
  const info = await fetch(url + "/api/v4/personal_access_tokens/self", options)
  if (!info.ok) throw new Error("Service account unavailable")
  const { scopes, expires_at, user_id } = (await info.json()) as {
    scopes: string[]
    expires_at: string
    user_id: number
  }
  if (
    scopes.sort().join(",") !== "read_api,read_repository" ||
    !Number.isSafeInteger(user_id) ||
    !(Date.parse(expires_at) > Date.now())
  ) {
    throw new Error("Invalid service account configuration")
  }

  const db = createDb(env.DATABASE_URL)
  try {
    const owners = await db
      .select({
        id: users.id,
        email: users.email,
        is_instance_admin: users.is_instance_admin,
      })
      .from(users)
      .limit(2)
    const owner = owners[0]
    if (
      owners.length !== 1 ||
      !owner?.is_instance_admin ||
      owner.email !== E2E_TEST_EMAIL ||
      (await getGitLabConfig(db))
    ) {
      throw new Error("Not a newly initialized candidate")
    }
    // A project service account supplies the existing connection. It has
    // neither an interactive OAuth client secret nor an inbound webhook.
    const [access, client, webhook] = await Promise.all([
      encryptField(token),
      encryptField(""),
      encryptField(randomBytes(32).toString("hex")),
    ])
    await saveGitLabConfig(db, {
      instance_url: url,
      client_id: "service-account-" + user_id,
      client_secret_enc: client.enc,
      client_secret_nonce: client.nonce,
      webhook_secret_enc: webhook.enc,
      webhook_secret_nonce: webhook.nonce,
    })
    await upsertGitLabTokens(db, {
      user_id: owner.id,
      access_token_enc: access.enc,
      access_token_nonce: access.nonce,
      refresh_token_enc: null,
      refresh_token_nonce: null,
      expires_at: new Date(expires_at),
    })
  } finally {
    await db.$client.end()
  }
}

await connect().catch(() => {
  // ORM errors can contain bound data and must never reach the job log.
  console.error("Could not link the read-only GitLab project to the new owner")
  process.exitCode = 1
})
