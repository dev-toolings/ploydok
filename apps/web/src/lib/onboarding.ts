// SPDX-License-Identifier: AGPL-3.0-only
import { createIsomorphicFn } from "@tanstack/react-start"
import { organizationDashboardPath } from "./organizations"

export type OnboardingDeploymentSource = "github" | "gitlab" | "image"

export type OnboardingChoice = OnboardingDeploymentSource | "skipped"
type RememberedChoice = Extract<OnboardingChoice, "image" | "skipped">

const SOURCE_COOKIE = "ploydok-onboarding-source"

function sourceCookieValue(userId: string, choice: RememberedChoice): string {
  return `${encodeURIComponent(userId)}:${choice}`
}

function readChoice(
  userId: string,
  value: string | undefined
): RememberedChoice | null {
  if (value === sourceCookieValue(userId, "skipped")) return "skipped"
  if (value === sourceCookieValue(userId, "image")) return "image"
  return null
}

export function rememberOnboardingChoice(
  userId: string,
  choice: OnboardingChoice
): void {
  if (typeof document === "undefined") return

  const secure = window.location.protocol === "https:" ? "; Secure" : ""
  document.cookie =
    choice === "skipped" || choice === "image"
      ? `${SOURCE_COOKIE}=${sourceCookieValue(userId, choice)}; Path=/; Max-Age=31536000; SameSite=Lax${secure}`
      : `${SOURCE_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax${secure}`
}

export const getRememberedOnboardingChoice = createIsomorphicFn()
  .client((userId: string): RememberedChoice | null => {
    const match = document.cookie.match(
      new RegExp(`(?:^|; )${SOURCE_COOKIE}=([^;]*)`)
    )
    return readChoice(userId, match?.[1])
  })
  .server(async (userId: string): Promise<RememberedChoice | null> => {
    try {
      const { getCookies } = await import("@tanstack/react-start/server")
      const cookies = getCookies()
      return readChoice(userId, cookies[SOURCE_COOKIE])
    } catch {
      return null
    }
  })

export function onboardingDashboardHref(
  slug: string | undefined,
  source?: OnboardingDeploymentSource
): string {
  const dashboard = slug ? organizationDashboardPath(slug) : "/dashboard"
  return source ? `${dashboard}?create=${source}` : dashboard
}
