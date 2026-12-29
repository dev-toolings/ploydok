// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { Link } from "@tanstack/react-router"
import { githubWebhookUrl } from "@ploydok/shared"
import {
  RiArrowDownSLine,
  RiArrowRightLine,
  RiQuestionLine,
} from "@remixicon/react"
import { useTranslation } from "react-i18next"
import { apiBaseUrl } from "../../../lib/api/base"
import type { AppInstallation } from "../../../lib/github"

type Topic = "create" | "install" | "access" | "webhook" | "verify"

export function installationTopic(installations: Array<AppInstallation>) {
  if (!installations.length) return "install"
  if (installations.every((item) => item.suspendedAt)) return "suspended"
  if (installations.some((item) => !item.suspendedAt && item.repositoryCount))
    return "webhook"
  return "access"
}

export function GitHubInstructions({ topic }: { topic: Topic }) {
  const { t } = useTranslation("onboarding")
  return (
    <ol className="list-decimal space-y-1.5 pl-5 text-sm leading-6 text-muted-foreground marker:font-medium marker:text-foreground">
      <li>{t(`guide.${topic}.first`)}</li>
      {topic === "create" && <li>{t("guide.permissions")}</li>}
      <li>{t(`guide.${topic}.second`)}</li>
      <li>{t(`guide.${topic}.third`)}</li>
    </ol>
  )
}

export function GitHubSetupHelp({
  topic,
  onboarding = false,
  installUrl,
}: {
  topic: Topic | "waiting" | "suspended"
  onboarding?: boolean
  installUrl?: string | null
}) {
  const { t } = useTranslation("onboarding")
  return (
    <details className="group/help rounded-xl border border-border bg-background text-sm">
      <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-xl px-3 py-2 font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
        <RiQuestionLine
          className="size-4 shrink-0 text-muted-foreground"
          aria-hidden
        />
        {t(`guide.${topic}.title`)}
        <RiArrowDownSLine
          className="ml-auto size-4 shrink-0 text-muted-foreground group-open/help:rotate-180"
          aria-hidden
        />
      </summary>
      <div className="space-y-3 px-4 pb-4">
        {topic === "waiting" || topic === "suspended" ? (
          <p className="leading-6 text-muted-foreground">
            {t(`guide.${topic}.hint`)}
          </p>
        ) : (
          <GitHubInstructions topic={topic} />
        )}
        {topic === "webhook" || (topic === "create" && !onboarding) ? (
          <GitHubUrls installUrl={installUrl} />
        ) : null}
        {onboarding ? (
          <>
            <p className="text-xs leading-5 text-muted-foreground">
              {t("guide.manual")}
            </p>
            {topic !== "waiting" && (
              <div className="divide-y divide-border border-t border-border">
                {(["install", "access", "webhook", "verify"] as const).map(
                  (step) =>
                    step === topic ? null : (
                      <details key={step}>
                        <summary className="cursor-pointer rounded-sm py-3 font-medium focus-visible:ring-2 focus-visible:ring-ring">
                          {t(`guide.${step}.title`)}
                        </summary>
                        <div className="space-y-3 pb-3">
                          <GitHubInstructions topic={step} />
                          {step === "webhook" && (
                            <GitHubUrls installUrl={installUrl} />
                          )}
                        </div>
                      </details>
                    )
                )}
              </div>
            )}
          </>
        ) : (
          <Link
            to="/guide"
            className="inline-flex items-center gap-1 font-medium text-primary underline-offset-2 hover:underline"
          >
            {t("guide.open")}
            <RiArrowRightLine aria-hidden className="size-4" />
          </Link>
        )}
      </div>
    </details>
  )
}

// These are suggested addresses, never proof that GitHub can reach the server.
// The installer routes /github/* directly, separately from the /api proxy.
export function GitHubUrls({ installUrl }: { installUrl?: string | null }) {
  const { t } = useTranslation("onboarding")
  const [origins, setOrigins] = React.useState<{
    web: string
    api: URL
  } | null>(null)
  React.useEffect(() => {
    const web = window.location.origin
    setOrigins({ web, api: new URL(installUrl || apiBaseUrl(), web) })
  }, [installUrl])

  if (!origins) return null
  const { web, api } = origins
  const webhook = githubWebhookUrl(api.origin)

  return (
    <div className="space-y-2">
      <p className="text-xs leading-5 text-muted-foreground">
        {t("guide.addressHint")}
      </p>
      <dl className="grid gap-2 rounded-lg bg-muted/50 p-3">
        {[
          [t("settings:github.homepageUrl"), web],
          [
            t("settings:github.callbackUrl"),
            api.origin + "/github/app/callback",
          ],
          [t("settings:github.setupUrl"), api.origin + "/github/app/setup"],
          [
            t("settings:github.webhookUrl"),
            webhook ?? "/github/webhook",
          ],
        ].map(([label, value]) => (
          <div
            key={label}
            className="grid gap-0.5 sm:grid-cols-[8rem_minmax(0,1fr)] sm:gap-3"
          >
            <dt className="text-xs font-medium text-muted-foreground">
              {label}
            </dt>
            <dd className="font-mono text-xs break-all select-all">{value}</dd>
          </div>
        ))}
      </dl>
      <p className="text-xs leading-5 text-muted-foreground">
        {t(webhook ? "guide.httpsEndpoint" : "guide.privateEndpoint")}
      </p>
    </div>
  )
}
