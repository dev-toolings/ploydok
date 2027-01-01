// SPDX-License-Identifier: AGPL-3.0-only
import { useTranslation } from "react-i18next"
import { RiArrowRightUpLine } from "@remixicon/react"

const DOCS = [
  {
    href: "https://developers.cloudflare.com/tunnel/",
    key: "overview",
  },
  {
    href: "https://developers.cloudflare.com/tunnel/concepts/",
    key: "concepts",
  },
  {
    href: "https://developers.cloudflare.com/tunnel/concepts/routing/",
    key: "routing",
  },
  {
    href: "https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/get-started/create-remote-tunnel/",
    key: "dashboard",
  },
] as const

const STEPS = ["install", "connect", "route", "protect"] as const
const PARTS = ["tunnel", "connector", "replica", "route"] as const
const STATES = ["healthy", "degraded", "down", "inactive"] as const

export function TunnelGuide() {
  const { t } = useTranslation("cloudflare")
  return (
    <div className="min-w-0 space-y-4">
      <section className="space-y-2">
        <h3 className="text-[13px] font-medium">{t("tunnelGuide.howTitle")}</h3>
        <ol className="list-decimal space-y-1.5 pl-4 text-[13px] leading-5 text-muted-foreground">
          {STEPS.map((step) => (
            <li key={step}>{t("tunnelGuide.how." + step)}</li>
          ))}
        </ol>
      </section>

      <section className="space-y-2">
        <h3 className="text-[13px] font-medium">
          {t("tunnelGuide.partsTitle")}
        </h3>
        <dl className="space-y-2">
          {PARTS.map((part) => (
            <div key={part} className="space-y-0.5">
              <dt className="text-[13px] font-medium">
                {t("tunnelGuide.parts." + part + ".title")}
              </dt>
              <dd className="text-[13px] leading-5 text-pretty text-muted-foreground">
                {t("tunnelGuide.parts." + part + ".body")}
              </dd>
            </div>
          ))}
        </dl>
      </section>

      <section className="space-y-2">
        <h3 className="text-[13px] font-medium">
          {t("tunnelGuide.routeTitle")}
        </h3>
        <p className="text-[13px] leading-5 text-pretty text-muted-foreground">
          {t("tunnelGuide.routeBody")}
        </p>
      </section>

      <section className="space-y-2">
        <h3 className="text-[13px] font-medium">
          {t("tunnelGuide.managedTitle")}
        </h3>
        <p className="text-[13px] leading-5 text-pretty text-muted-foreground">
          {t("tunnelGuide.managedBody")}
        </p>
      </section>

      <section className="space-y-2">
        <h3 className="text-[13px] font-medium">
          {t("tunnelGuide.statusTitle")}
        </h3>
        <ul className="space-y-1.5 text-[13px] leading-5 text-muted-foreground">
          {STATES.map((state) => (
            <li key={state}>
              <span className="font-medium text-foreground">
                {t("health." + state)}
              </span>
              {": "}
              {t("tunnelGuide.status." + state)}
            </li>
          ))}
        </ul>
      </section>

      <section className="space-y-2">
        <h3 className="text-[13px] font-medium">
          {t("tunnelGuide.ploydokTitle")}
        </h3>
        <p className="text-[13px] leading-5 text-pretty text-muted-foreground">
          {t("tunnelGuide.ploydokBody")}
        </p>
      </section>

      <section className="space-y-2">
        <h3 className="text-[13px] font-medium">
          {t("tunnelGuide.docsTitle")}
        </h3>
        <ul className="space-y-1">
          {DOCS.map((doc) => (
            <li key={doc.key}>
              <a
                href={doc.href}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex min-h-11 items-center gap-1 text-[13px] font-medium underline underline-offset-2 sm:min-h-8"
              >
                {t("tunnelGuide.docs." + doc.key)}
                <RiArrowRightUpLine aria-hidden="true" className="size-3.5" />
              </a>
            </li>
          ))}
        </ul>
      </section>
    </div>
  )
}
