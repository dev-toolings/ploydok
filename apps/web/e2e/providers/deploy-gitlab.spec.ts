// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Deploy an application from GitLab.
 *
 * Verifies the real browser flow: project search, explicit branch selection,
 * CSRF-protected UI creation, then GitLab clone → build → run.
 *
 * DoD:
 *   - App created from a GitLab repo reaches `running` within 180 s.
 *   - Caddy serves HTTP 200 on the app domain.
 *
 * Requires PLOYDOK_FULL_INFRA=1 and a connected GitLab test account.
 *
 * Env:
 *   E2E_GITLAB_REPO_FULL_NAME     e.g. "dev-toolings/ploydok-hello"
 *   E2E_GITLAB_PROJECT_ID         numeric GitLab project id
 *   E2E_GITLAB_BRANCH             default "main"
 *   E2E_GITLAB_EXPECTED_BODY      optional exact HTTP response marker
 *   The fixture repository must contain a working Dockerfile.
 */
import AxeBuilder from "@axe-core/playwright"
import { expect, test } from "@playwright/test"
import { API_URL, WEB_URL, loginWithBackupCode } from "../helpers/auth"
import type { Page } from "@playwright/test"

const FULL_INFRA = process.env.PLOYDOK_FULL_INFRA === "1"
const RELEASE_GATE = process.env.PLOYDOK_RELEASE_GATE === "1"
const REPO = process.env.E2E_GITLAB_REPO_FULL_NAME
const GITLAB_PROJECT_ID = process.env.E2E_GITLAB_PROJECT_ID
const BRANCH = process.env.E2E_GITLAB_BRANCH ?? "main"
const EXPECTED_PLATFORM_VERSION = process.env.E2E_EXPECTED_PLATFORM_VERSION

const POLL_INTERVAL_MS = 3_000
const DEPLOY_TIMEOUT_MS = 180_000

async function expectNoSeriousViolations(page: Page): Promise<void> {
  const result = await new AxeBuilder({ page }).analyze()
  const blocking = result.violations.filter((violation) =>
    ["critical", "serious"].includes(violation.impact ?? "")
  )
  expect(
    blocking.map(({ id, nodes }) => ({
      id,
      targets: nodes.map((node) => node.target),
    }))
  ).toEqual([])
}

type AppRow = {
  id: string
  name: string
  status: string
  domain: string | null
  publicUrl: string | null
}

async function csrfHeaders(page: Page) {
  const response = await page.request.get(`${API_URL}/auth/csrf`)
  expect(response.status()).toBe(200)
  const { token } = (await response.json()) as { token: string }
  return { "x-csrf-token": token }
}

// A newly connected account has no project catalogue until the worker syncs it.
async function syncGitLab(page: Page) {
  const url = `${API_URL}/gitlab/installations`
  const response = await page.request.post(`${url}/sync`, {
    headers: await csrfHeaders(page),
  })
  expect(response.status()).toBe(202)
  await expect
    .poll(
      async () => {
        const status = await page.request.get(`${url}/cache-status`)
        expect(status.status()).toBe(200)
        const { syncStatus } = (await status.json()) as { syncStatus: string }
        if (syncStatus === "failed")
          throw new Error("GitLab repository sync failed")
        return syncStatus
      },
      { timeout: 30_000 }
    )
    .toBe("completed")
}

async function waitForStatus(
  page: Page,
  appId: string,
  target: "running" | "stopped",
  timeoutMs: number
): Promise<AppRow> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const res = await page.request.get(`${API_URL}/apps/${appId}`)
    if (res.ok()) {
      const body = (await res.json()) as { app: AppRow }
      if (body.app.status === target) return body.app
      if (target === "running" && body.app.status === "failed") {
        throw new Error(`app ${appId} entered 'failed' during deploy`)
      }
    }
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS))
  }
  throw new Error(
    `app ${appId} did not reach '${target}' within ${timeoutMs}ms`
  )
}

test.describe("Deploy from GitLab", () => {
  test.beforeAll(() => {
    if (
      RELEASE_GATE &&
      (!FULL_INFRA || !REPO || !GITLAB_PROJECT_ID || !EXPECTED_PLATFORM_VERSION)
    ) {
      throw new Error(
        "GitLab release gate is mandatory: full infra, repository, project id and exact candidate version must be configured"
      )
    }
  })
  test.skip(
    !RELEASE_GATE && (!FULL_INFRA || !REPO || !GITLAB_PROJECT_ID),
    "requires PLOYDOK_FULL_INFRA=1, E2E_GITLAB_REPO_FULL_NAME, E2E_GITLAB_PROJECT_ID"
  )

  // A retry would try to redeem an already consumed one-time code.
  test.describe.configure({ retries: 0 })
  test.setTimeout(DEPLOY_TIMEOUT_MS + 30_000)

  let createdAppId: string | undefined
  test.afterEach(async ({ page }) => {
    if (!createdAppId) return
    const appId = createdAppId
    createdAppId = undefined
    const url = `${API_URL}/apps/${appId}`
    try {
      const stop = await page.request.post(`${url}/stop`, {
        headers: await csrfHeaders(page),
      })
      expect(stop.status()).toBe(202)
      await waitForStatus(page, appId, "stopped", 30_000)
    } finally {
      // Deletion also cleans failed builds which may never have started.
      const deletion = await page.request.delete(url, {
        headers: await csrfHeaders(page),
      })
      expect(deletion.status()).toBe(202)
      const { jobId } = (await deletion.json()) as { jobId: string }
      await expect
        .poll(
          async () => {
            const response = await page.request.get(
              `${API_URL}/apps/deletion-jobs/${jobId}`
            )
            expect(response.status()).toBe(200)
            const { job } = (await response.json()) as {
              job: { appId: string; status: string }
            }
            expect(job.appId).toBe(appId)
            if (["failed", "cancelled"].includes(job.status)) {
              throw new Error(`App deletion ${job.status}`)
            }
            return job.status
          },
          { timeout: 60_000 }
        )
        .toBe("succeeded")
      expect((await page.request.get(url)).status()).toBe(404)
    }
  })

  test("GitLab repo → build → container running + HTTP 200", async ({
    page,
    browser,
  }) => {
    if (RELEASE_GATE) {
      const health = await fetch(`${API_URL}/health`)
      expect(health.ok, "candidate API health endpoint must respond").toBe(true)
      const body = (await health.json()) as { version?: string }
      expect(
        body.version,
        "the browser gate must target the exact candidate"
      ).toBe(EXPECTED_PLATFORM_VERSION)
    }
    const repoFullName = REPO!
    await page
      .context()
      .addCookies([{ name: "ploydok-locale", value: "en", url: WEB_URL }])
    await loginWithBackupCode(page)
    await syncGitLab(page)
    const dashboardUrl = page.url()
    const orgSlug = /\/orgs\/([^/]+)\/dashboard/.exec(dashboardUrl)?.[1]
    expect(
      orgSlug,
      "authenticated dashboard must identify the workspace"
    ).toBeTruthy()

    await page.goto("/onboarding")
    await expect(page.getByRole("main")).toBeVisible()
    await page.keyboard.press("Tab")
    await expect(page.locator(":focus")).toBeVisible()
    await expectNoSeriousViolations(page)
    await page.goto(dashboardUrl)

    await page
      .getByRole("button", { name: "New application", exact: true })
      .click()
    const wizard = page.getByRole("dialog", { name: "New application" })
    await expect(wizard).toBeVisible()
    const gitLabTab = wizard.getByRole("tab", { name: /gitlab/i })
    await expect(gitLabTab).toBeEnabled()
    // Axe samples effective contrast, including the step's opening opacity.
    // Wait for finite transitions only, since loading indicators may loop.
    await wizard.evaluate(async (dialog) => {
      const finite = dialog
        .getAnimations({ subtree: true })
        .filter((animation) =>
          Number.isFinite(animation.effect?.getComputedTiming().endTime)
        )
      await Promise.allSettled(finite.map((animation) => animation.finished))
    })
    await expectNoSeriousViolations(page)
    await gitLabTab.click()
    const parts = repoFullName.split("/")
    const name = parts.pop()!
    const namespace = parts.join("/")
    await wizard.getByLabel("Search GitLab projects").fill(name)
    await wizard
      .getByRole("option")
      .filter({ has: page.getByText(name, { exact: true }) })
      .filter({ has: page.getByText(namespace, { exact: true }) })
      .click()

    const branchDialog = page.getByRole("dialog", {
      name: "Choose a branch",
    })
    await expect(branchDialog).toBeVisible()
    await branchDialog.getByLabel("Search a branch").fill(BRANCH)
    await branchDialog
      .getByRole("option")
      .getByText(BRANCH, { exact: true })
      .click()
    await branchDialog
      .getByRole("button", { name: "Choose this branch" })
      .click()

    const appName = `e2e-gitlab-${Date.now()}`
    await wizard.getByLabel("Application name").fill(appName)
    const next = wizard.getByRole("button", { name: "Continue", exact: true })
    await next.click()
    await wizard.getByRole("radio", { name: /^Dockerfile/i }).click()
    await next.click() // Build
    await next.click() // Database
    await next.click() // Environment
    await wizard.getByRole("button", { name: "Check domain" }).click()
    await expect(wizard.getByText("Hostname is available")).toBeVisible()
    await next.click() // Domain
    await wizard.getByRole("radio", { name: /^Nano\b/ }).click()

    const [createRes] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.url() === `${API_URL}/apps` &&
          response.request().method() === "POST"
      ),
      wizard.getByRole("button", { name: "Create application" }).click(),
    ])
    expect(createRes.status(), "POST /apps must create a new application").toBe(
      201
    )
    const { app } = (await createRes.json()) as { app: AppRow }
    expect(app.name).toBe(appName)
    expect(app.id).toBeTruthy()
    createdAppId = app.id
    expect(Boolean(createRes.request().headers()["x-csrf-token"])).toBe(true)
    const body = createRes.request().postDataJSON() as Record<string, unknown>
    const expected = {
      name: appName,
      gitProvider: "gitlab",
      repoFullName,
      gitlabProjectId: Number(GITLAB_PROJECT_ID),
      branch: BRANCH,
      buildMethod: "docker",
      plan: "nano",
    }
    for (const [key, value] of Object.entries(expected)) {
      expect(body[key], `POST /apps field ${key}`).toBe(value)
    }

    const running = await waitForStatus(
      page,
      app.id,
      "running",
      DEPLOY_TIMEOUT_MS
    )
    expect(running.domain, "app should expose a domain").toBeTruthy()

    await page.goto(`/orgs/${orgSlug!}/apps/${app.id}`)
    await expect(page.getByRole("main")).toBeVisible()
    await expect(
      page.getByRole("heading", { name: appName, level: 1, exact: true })
    ).toBeVisible()
    const navigation = page.getByRole("navigation", {
      name: appName,
      exact: true,
    })
    await expect(navigation.locator('a[aria-current="page"]')).toHaveAttribute(
      "href",
      `/orgs/${orgSlug!}/apps/${app.id}/settings`
    )
    await expectNoSeriousViolations(page)

    // Chromium resolves wildcard localhost domains on a disposable runner.
    // Use a clean context so the deployed application never gets admin cookies.
    const appUrl = new URL(running.publicUrl ?? `https://${running.domain}`)
    expect(appUrl.hostname).toBe(running.domain)
    expect(appUrl.protocol).toBe(new URL(WEB_URL).protocol)
    const probe = await browser.newPage()
    try {
      const response = await probe.goto(appUrl.href)
      expect(response?.request().redirectedFrom()).toBeNull()
      expect(response?.status()).toBe(200)
      const marker = process.env.E2E_GITLAB_EXPECTED_BODY
      if (marker) {
        expect(
          (await response!.text()).trim() === marker,
          "Caddy must serve the GitLab fixture body"
        ).toBe(true)
      }
    } finally {
      await probe.close()
    }
  })
})
