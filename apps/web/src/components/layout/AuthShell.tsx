// SPDX-License-Identifier: AGPL-3.0-only

import { useTranslation } from "react-i18next"
import { cn } from "@workspace/ui/lib/utils"
import {
  AtlasShowcase,
  InfrastructureGraphic,
  LoginTemplateSwitcher,
  MidnightSky,
} from "../auth/LoginTemplates"
import motion from "../auth/LoginMotion.module.css"
import { LanguageSwitcher } from "../i18n/LanguageSwitcher"
import type * as React from "react"
import type { LoginTemplate } from "../auth/LoginTemplates"

/** BoardUI iso public auth shell (login, setup, invitations). */
export function AuthShell({
  title,
  subtitle,
  eyebrow,
  children,
  className,
  showcase,
  loginLayout,
}: {
  title: string
  subtitle?: string
  eyebrow?: string
  children: React.ReactNode
  className?: string
  showcase?: React.ReactNode
  loginLayout?: { value: LoginTemplate; onChange: (value: LoginTemplate) => void }
}): React.JSX.Element {
  const { t } = useTranslation("common")
  const isLogin = !!loginLayout
  const withShowcase = isLogin || Boolean(showcase)
  const template = loginLayout?.value ?? "classic"
  const centered = template === "essential" || template === "midnight"
  const form = (
    <section
      className={cn(
        "flex min-w-0 flex-1 flex-col bg-background px-6 py-6 text-foreground sm:px-10 sm:py-8 lg:px-14 lg:py-10",
        withShowcase
          ? "min-h-svh"
          : "rounded-2xl border border-border shadow-[var(--shadow-elevated)]",
        isLogin && "relative z-10 px-4 py-4 sm:px-8 sm:py-6 lg:px-10 lg:py-7",
        centered && "bg-transparent",
        template === "midnight" &&
          "[--background:#101a30] [--muted-foreground:#afbdd5] [--muted:#1b2944] [--panel-inset:#101a30] [&_input]:placeholder:text-muted-foreground/90",
        template === "atlas" && "max-lg:bg-[#eff5ff] max-lg:dark:bg-background",
        className
      )}
    >
      <div className="@container flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5" aria-label="Ploydok">
          <img
            src="/ploydok-mark.png"
            alt=""
            className="size-8 object-contain"
            aria-hidden="true"
          />
          <span
            className={cn(
              "text-sm font-semibold tracking-[-0.015em]",
              isLogin && "hidden @[22rem]:inline"
            )}
          >
            Ploydok
          </span>
        </div>
        {loginLayout && <LoginTemplateSwitcher {...loginLayout} />}
      </div>

      <div
        className={cn(
          "mx-auto flex w-full max-w-[410px] flex-1 flex-col justify-center",
          withShowcase ? "py-12 lg:py-16" : "py-10",
          isLogin && "py-8 lg:py-8",
          template === "essential" && "max-w-[380px]",
          template === "midnight" && "max-w-[464px]"
        )}
      >
        <div
          className={cn(
            template === "midnight" && motion.midnightCard,
            template === "midnight" &&
              "rounded-3xl border border-white/15 bg-background/95 p-5 shadow-2xl sm:p-9",
            template === "atlas" &&
              "max-lg:rounded-2xl max-lg:border max-lg:border-border max-lg:bg-background max-lg:p-5 max-lg:shadow-sm"
          )}
        >
          <header className={cn("mb-8", centered && "mb-6 text-center")}>
            {template === "atlas" && (
              <InfrastructureGraphic className="mx-auto mb-2 w-36 lg:hidden" />
            )}
            {eyebrow && template === "classic" ? (
              <p className="mb-3 text-xs font-semibold text-primary">
                {eyebrow}
              </p>
            ) : null}
            <h1 className="text-[1.75rem] leading-tight font-semibold text-foreground sm:text-[2rem]">
              {title}
            </h1>
            {subtitle ? (
              <p className="mt-2.5 text-sm leading-6 text-balance text-muted-foreground">
                {subtitle}
              </p>
            ) : null}
          </header>
          <div className="flex flex-col gap-5">{children}</div>
        </div>
      </div>

      <div className="flex flex-col items-center gap-2">
        <LanguageSwitcher
          compact
          className={
            isLogin
              ? "[&_button]:min-h-11 [&_button]:min-w-11 sm:[&_button]:min-h-8 sm:[&_button]:min-w-8"
              : undefined
          }
        />
        <p className="text-center text-xs text-muted-foreground">
          {t("footer.license")}
        </p>
      </div>
    </section>
  )

  if (!withShowcase) {
    return (
      <main className="flex min-h-dvh items-center justify-center bg-muted/50 p-4 sm:p-8">
        <div className="w-full max-w-md">{form}</div>
      </main>
    )
  }

  return (
    <main
      className={cn(
        "relative isolate grid min-h-svh grid-cols-1 bg-background",
        !centered && "lg:grid-cols-2",
        isLogin && template === "classic" && motion.classic,
        template === "essential" && motion.essential,
        template === "midnight" &&
          "dark bg-[#080e1c] bg-[radial-gradient(ellipse_at_top,#102957,transparent_64%)]"
      )}
    >
      {form}
      {template === "classic" && (
        <div className="hidden min-w-0 py-1 pr-1 pl-6 lg:grid xl:pl-8">
          {isLogin ? <DeployShowcase /> : showcase}
        </div>
      )}
      {template === "atlas" && <AtlasShowcase />}
      {template === "midnight" && <MidnightSky />}
    </main>
  )
}

// Chrome du panneau : gradients, grille masquée, barre haute, footer. Le
// contenu est fourni par l'appelant — /login montre le pitch produit, /setup
// l'avancement du first boot.
export function AuthShowcaseFrame({
  label,
  badge,
  eyebrow,
  title,
  description,
  footer,
  children,
}: {
  label: string
  badge: string
  eyebrow: string
  title: React.ReactNode
  description: string
  footer: string
  children?: React.ReactNode
}): React.JSX.Element {
  const { t } = useTranslation("auth")
  return (
    <aside
      className="relative flex min-w-0 flex-col overflow-hidden rounded-[28px] bg-[oklch(0.235_0.055_258)] text-[oklch(0.97_0.006_250)] shadow-[0_24px_70px_rgba(18,32,58,0.16)]"
      aria-label={t("platformOverview")}
    >
      <div
        className="absolute inset-0 opacity-90"
        style={{
          backgroundImage:
            "radial-gradient(circle at 75% 18%, oklch(0.63 0.2 255 / 0.32), transparent 34%), radial-gradient(circle at 18% 92%, oklch(0.68 0.16 220 / 0.18), transparent 38%)",
        }}
      />
      <div
        className="absolute inset-0 opacity-[0.13]"
        style={{
          backgroundImage:
            "linear-gradient(oklch(0.9 0.02 250 / 0.4) 1px, transparent 1px), linear-gradient(90deg, oklch(0.9 0.02 250 / 0.4) 1px, transparent 1px)",
          backgroundSize: "44px 44px",
          maskImage: "linear-gradient(to bottom, black, transparent 85%)",
        }}
      />

      <div className="relative z-10 flex items-center justify-between p-8 text-xs text-white/65 xl:p-10">
        <span className="font-sans">{label}</span>
        <span className="inline-flex items-center gap-2 rounded-full border border-white/15 bg-white/5 px-3 py-1.5">
          <span className="size-1.5 rounded-full bg-[oklch(0.78_0.18_145)] shadow-[0_0_14px_oklch(0.78_0.18_145)]" />
          {badge}
        </span>
      </div>

      <div className="relative z-10 mx-auto flex w-full max-w-[760px] flex-1 flex-col justify-center px-12 pb-10 xl:px-16">
        <p className="mb-5 font-sans text-xs text-[oklch(0.76_0.12_235)]">
          {eyebrow}
        </p>
        <h2 className="max-w-[650px] text-[clamp(2rem,3.55vw,3.5rem)] leading-[1.1] font-semibold tracking-tight text-balance">
          {title}
        </h2>
        <p className="mt-5 max-w-[520px] text-sm leading-6 text-white/62 xl:text-base xl:leading-7">
          {description}
        </p>
        {children}
      </div>

      <p className="relative z-10 p-8 text-xs text-white/65 xl:p-10">
        {footer}
      </p>
    </aside>
  )
}

/** Panneau de droite par défaut : le pitch produit affiché sur /login. */
function DeployShowcase(): React.JSX.Element {
  const { t } = useTranslation("auth")
  return (
    <AuthShowcaseFrame
      label={t("login.showcase.label")}
      badge={t("login.showcase.badge")}
      eyebrow={t("login.showcase.eyebrow")}
      title={
        <>
          {t("login.showcase.titleLine1")}
          <br />
          {t("login.showcase.titleLine2")}
        </>
      }
      description={t("login.showcase.description")}
      footer={t("login.showcase.footer")}
    >
      <ShowcasePanel
        title={t("login.showcase.panelTitle")}
        meta={t("login.showcase.panelMeta")}
      >
        <ShowcaseStep
          index="01"
          label={t("login.showcase.stepRepo")}
          meta="github/main"
          done
        />
        <ShowcaseStep
          index="02"
          label={t("login.showcase.stepImage")}
          meta="sha-7f29a1"
          done
        />
        <ShowcaseStep
          index="03"
          label={t("login.showcase.stepRollout")}
          meta="2/2 healthy"
          active
        />
      </ShowcasePanel>
    </AuthShowcaseFrame>
  )
}

/** Carte sombre listant des `ShowcaseStep`. */
export function ShowcasePanel({
  title,
  meta,
  children,
}: {
  title: string
  meta: string
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <div className="mt-12 max-w-[620px] rounded-[18px] border border-white/12 bg-[oklch(0.19_0.035_258/0.82)] p-3 shadow-[0_30px_90px_rgba(0,0,0,0.28)]">
      <div className="flex items-center justify-between border-b border-white/8 px-2 pb-3">
        <div className="flex items-center gap-2 text-xs text-white/58">
          <span className="size-2 rounded-full bg-[oklch(0.72_0.17_148)]" />
          {title}
        </div>
        <span className="font-sans text-xs text-white/35">
          {meta}
        </span>
      </div>
      <div
        data-slot="showcase-steps"
        className="grid grid-cols-[auto_1fr_auto] items-center gap-x-4 gap-y-4 px-2 py-4 text-xs"
      >
        {children}
      </div>
    </div>
  )
}

export function ShowcaseStep({
  index,
  label,
  meta,
  done = false,
  active = false,
}: {
  index: string
  label: string
  meta: string
  done?: boolean
  active?: boolean
}): React.JSX.Element {
  return (
    <>
      <span className="font-sans text-xs text-white/32">{index}</span>
      <span className="flex items-center gap-2.5 text-white/82">
        <span
          className={cn(
            "size-2 rounded-full border",
            done && "border-[oklch(0.72_0.17_148)] bg-[oklch(0.72_0.17_148)]",
            active &&
              "border-[oklch(0.7_0.16_240)] bg-[oklch(0.7_0.16_240)] shadow-[0_0_16px_oklch(0.7_0.16_240/0.75)] motion-safe:animate-pulse"
          )}
        />
        {label}
      </span>
      <span className="font-sans text-xs text-white/40">{meta}</span>
    </>
  )
}

export const authFieldClass =
  "h-12 rounded-[10px] border border-input bg-background px-3.5 text-foreground shadow-[var(--shadow-xs)] transition-[border-color,box-shadow] duration-200 placeholder:text-muted-foreground/65 focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/20"

export const authLabelClass = "text-sm font-medium text-foreground"

/**
 * Champ des surfaces d'auth. Volontairement bâti sur `<input>` natif : le
 * primitive `Input` de @workspace/ui impose `text-base md:text-sm`, que
 * `authFieldClass` ne surcharge pas — deux pages qui mélangent les deux
 * n'ont pas la même taille de texte.
 */
export function Field({
  id,
  label,
  type = "text",
  value,
  onChange,
  placeholder,
  autoComplete,
  mono = false,
  minLength,
  maxLength,
  inputMode,
  pattern,
  inputClassName,
  adornment,
  error,
}: {
  id: string
  label: string
  type?: string
  value: string
  onChange: (v: string) => void
  placeholder?: string
  autoComplete?: string
  mono?: boolean
  minLength?: number
  maxLength?: number
  inputMode?: React.ComponentProps<"input">["inputMode"]
  pattern?: string
  inputClassName?: string
  /** Contrôle superposé à droite du champ (toggle de visibilité, etc.). */
  adornment?: React.ReactNode
  /** Message de validation, typiquement une issue Zod pour ce champ. */
  error?: string
}): React.JSX.Element {
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className={authLabelClass}>
        {label}
      </label>
      <div className="relative">
        <input
          id={id}
          type={type}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          autoComplete={autoComplete}
          placeholder={placeholder}
          minLength={minLength}
          maxLength={maxLength}
          inputMode={inputMode}
          pattern={pattern}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? `${id}-error` : undefined}
          className={cn(
            authFieldClass,
            "w-full",
            mono && "font-mono",
            adornment && "pr-10",
            error &&
              "border-destructive focus-visible:border-destructive focus-visible:ring-destructive/20",
            inputClassName
          )}
        />
        {adornment}
      </div>
      {error ? (
        <p id={`${id}-error`} className="text-xs text-destructive" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  )
}
