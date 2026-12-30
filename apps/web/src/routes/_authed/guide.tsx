// SPDX-License-Identifier: AGPL-3.0-only
import { Link, createFileRoute } from "@tanstack/react-router"
import { useTranslation } from "react-i18next"
import {
  RiArrowDownSLine,
  RiArrowRightLine,
  RiExternalLinkLine,
} from "@remixicon/react"
import { Skeleton } from "@workspace/ui/components/skeleton"
import { createPageHead } from "../../lib/page-metadata"
import { ShellPage } from "../../components/layout/AppShell"
import {
  GitHubInstructions,
  GitHubUrls,
  installationTopic,
} from "../../components/settings/providers/GitHubSetupHelp"
import { useSessionMe } from "../../lib/auth"
import { useGitProviderStatus } from "../../lib/git-providers"
import {
  useGitHubAppCredentialsStatus,
  useInstallations,
} from "../../lib/github"
import type * as React from "react"

export const Route = createFileRoute("/_authed/guide")({
  head: createPageHead("guide"),
  component: GuidePage,
})

function GuidePage(): React.JSX.Element {
  const { t } = useTranslation("onboarding")
  const me = useSessionMe()
  const provider = useGitProviderStatus()
  const github = provider.data?.github
  const admin = me?.is_instance_admin === true
  const credentials = useGitHubAppCredentialsStatus({
    enabled: admin && github?.configured === true,
  })
  const installations = useInstallations({
    enabled: Boolean(
      me &&
      github?.configured &&
      (!admin || credentials.data?.status === "readable")
    ),
  })
  const visible =
    !admin || credentials.data?.status === "readable"
      ? installations.data?.installations
      : undefined
  const active = visible?.filter((item) => !item.suspendedAt)
  const unavailable =
    provider.isError ||
    (github?.configured &&
      (installations.isError || (admin && credentials.isError)))
  function currentTopic() {
    if (unavailable || !github || !me) return null
    if (!github.configured) return admin ? "create" : "waiting"
    if (admin && credentials.data?.status === "unreadable") return "recover"
    if (admin && credentials.data?.status === "not_configured") return "create"
    if (!visible) return null
    const topic = installationTopic(visible)
    if (!admin && github.connected && topic !== "suspended") return "access"
    return topic
  }
  const next = currentTopic()

  return (
    <ShellPage
      title={t("settings:guide.title")}
      description={t("settings:guide.description")}
      eyebrow={t("guide.eyebrow")}
    >
      <div className="mx-auto max-w-5xl space-y-6">
        <header className="rounded-2xl bg-panel p-5 sm:p-6">
          <div className="flex flex-col gap-6 lg:flex-row lg:items-start lg:justify-between">
            <div className="max-w-3xl space-y-3">
              <p className="text-xs font-semibold text-primary">
                {t("guide.heading")}
              </p>
              <h1
                className="text-xl leading-[26px] font-medium text-foreground"
                aria-live="polite"
              >
                {next ? (
                  t(`guide.${next}.title`)
                ) : unavailable ? (
                  t("guide.unavailable")
                ) : (
                  <>
                    <span className="sr-only">{t("guide.loading")}</span>
                    <Skeleton className="h-[26px] w-64 max-w-full" />
                  </>
                )}
              </h1>
              <p className="text-sm leading-6 text-muted-foreground">
                {next === "waiting" ||
                next === "suspended" ||
                next === "recover"
                  ? t(`guide.${next}.hint`)
                  : t("guide.manual")}
              </p>
              <Link
                to="/settings/git-providers/$slug"
                params={{ slug: "github" }}
                className="inline-flex items-center gap-1 text-sm font-medium text-primary underline-offset-2 hover:underline"
              >
                {t("guide.openSettings")}
                <RiArrowRightLine aria-hidden className="size-4" />
              </Link>
            </div>
            <div className="grid gap-2 sm:grid-cols-2 lg:min-w-64 lg:grid-cols-1">
              <StatusRow
                label={t("guide.appCreated")}
                loading={provider.isLoading}
                value={
                  github && !provider.isError
                    ? t(github.configured ? "guide.yes" : "guide.no")
                    : t("guide.unknown")
                }
              />
              <StatusRow
                label={t("guide.activeInstalls")}
                loading={
                  provider.isLoading ||
                  installations.isLoading ||
                  credentials.isLoading
                }
                value={
                  active && !unavailable && github?.configured
                    ? String(active.length)
                    : t("guide.unknown")
                }
              />
            </div>
          </div>
        </header>

        {(["create", "install", "access", "webhook", "verify"] as const).map(
          (topic, index) => (
            <GuideSection
              key={topic}
              eyebrow={t("guide.step", { count: index + 1 })}
              title={t(`guide.${topic}.title`)}
            >
              <GitHubInstructions topic={topic} />
              {topic === "webhook" && (
                <div id="expected" className="scroll-mt-24">
                  <GitHubUrls installUrl={github?.install_url} />
                </div>
              )}
            </GuideSection>
          )
        )}

        <GuideSection
          eyebrow={t("guide.troubleshooting")}
          title={t("guide.troubleTitle")}
        >
          <div className="divide-y divide-border">
            {(
              [
                "return",
                "missing",
                "delivery",
                "signature",
                "unconfigured",
                "ignored",
              ] as const
            ).map((issue) => (
              <details key={issue} className="group/issue">
                <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 rounded-sm py-2 text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
                  {t(`guide.trouble.${issue}.title`)}
                  <RiArrowDownSLine
                    aria-hidden
                    className="size-4 shrink-0 text-muted-foreground group-open/issue:rotate-180"
                  />
                </summary>
                <p className="pb-4 text-sm leading-6 text-muted-foreground">
                  {t(`guide.trouble.${issue}.body`)}
                </p>
              </details>
            ))}
          </div>
          <a
            className="inline-flex items-center gap-1 text-sm font-medium text-primary hover:underline"
            href="https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/using-webhooks-with-github-apps"
            target="_blank"
            rel="noreferrer"
          >
            {t("guide.githubDocs")}
            <RiExternalLinkLine className="size-4" aria-hidden />
          </a>
        </GuideSection>
      </div>
    </ShellPage>
  )
}

function GuideSection({
  eyebrow,
  title,
  children,
}: {
  eyebrow: string
  title: string
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <section className="rounded-2xl bg-panel p-6">
      <p className="text-xs font-semibold text-primary">{eyebrow}</p>
      <h2 className="mt-2 text-xl font-medium">{title}</h2>
      <div className="mt-5 space-y-5">{children}</div>
    </section>
  )
}

function StatusRow({
  label,
  value,
  loading,
}: {
  label: string
  value: string
  loading: boolean
}): React.JSX.Element {
  return (
    <div className="flex flex-col gap-1 rounded-lg border border-border/70 bg-card px-3 py-2">
      <span className="text-xs text-muted-foreground">{label}</span>
      {loading ? (
        <Skeleton className="my-0.5 h-4 w-16" />
      ) : (
        <span className="text-sm font-medium">{value}</span>
      )}
    </div>
  )
}
