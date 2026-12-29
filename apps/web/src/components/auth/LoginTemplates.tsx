// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import {
  RiFocus2Line,
  RiLayoutColumnLine,
  RiMoonLine,
  RiStackLine,
} from "@remixicon/react"
import { cn } from "@workspace/ui/lib/utils"
import { useTranslation } from "react-i18next"
import motion from "./Atlas.module.css"
import loginMotion from "./LoginMotion.module.css"

const templates = [
  { id: "classic", Icon: RiLayoutColumnLine },
  { id: "essential", Icon: RiFocus2Line },
  { id: "atlas", Icon: RiStackLine },
  { id: "midnight", Icon: RiMoonLine },
] as const

export type LoginTemplate = (typeof templates)[number]["id"]

export function parseLoginTemplate(value: unknown): LoginTemplate | undefined {
  return templates.find((template) => template.id === value)?.id
}

export function LoginTemplateSwitcher({
  value,
  onChange,
}: {
  value: LoginTemplate
  onChange: (template: LoginTemplate) => void
}): React.JSX.Element {
  const { t } = useTranslation("auth")
  return (
    <fieldset className="inline-flex max-w-full flex-wrap justify-end gap-0.5 rounded-xl border border-border bg-muted p-0.5">
      <legend className="sr-only">{t("login.templates.label")}</legend>
      {templates.map(({ id, Icon }) => {
        const active = id === value
        const name = t(`login.templates.${id}`)
        return (
          <button
            key={id}
            type="button"
            aria-label={name}
            aria-pressed={active}
            title={name}
            onClick={() => onChange(id)}
            className={cn(
              "inline-flex min-h-11 min-w-11 cursor-pointer items-center justify-center gap-1.5 rounded-[9px] px-2.5 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
              active
                ? "bg-background text-foreground shadow-sm ring-1 ring-border"
                : "text-muted-foreground hover:text-foreground"
            )}
          >
            <Icon
              className={cn("size-[17px]", active && "text-primary")}
              aria-hidden="true"
            />
            <span
              className={
                active ? "hidden @[18rem]:inline" : "hidden @[34rem]:inline"
              }
            >
              {name}
            </span>
          </button>
        )
      })}
    </fieldset>
  )
}

// Decorative layers stay outside the form so switching the layout never
// replaces a live input, password manager target or WebAuthn control.
export function AtlasShowcase(): React.JSX.Element {
  const { t } = useTranslation("auth")
  return (
    <aside className="relative hidden min-w-0 flex-col items-center justify-center overflow-hidden bg-[#eff5ff] text-[#12254b] lg:order-first lg:flex">
      <div className="absolute inset-0 bg-[radial-gradient(#a5bde3_0.8px,transparent_0.8px)] [mask-image:linear-gradient(transparent_5%,black_65%,transparent)] bg-size-[22px_22px]" />
      <div className="relative z-10 w-full max-w-[740px] px-12 xl:px-20">
        <h2 className="text-[clamp(2rem,3.55vw,3.75rem)] leading-[1.08] font-semibold tracking-[-0.045em] whitespace-pre-line">
          {t("login.atlas.title")}
        </h2>
        <p className="mt-5 max-w-sm text-base leading-7 text-pretty text-[#465e88]">
          {t("login.atlas.description")}
        </p>
      </div>
      <InfrastructureGraphic className="relative mt-3 w-full max-w-[740px]" />
    </aside>
  )
}

export function InfrastructureGraphic({
  className,
}: {
  className: string
}): React.JSX.Element {
  const id = React.useId()
  return (
    <svg
      viewBox="0 0 640 350"
      className={className}
      aria-hidden="true"
      fill="none"
    >
      <defs>
        <linearGradient id={id} x1="0" x2="1" y1="0" y2="1">
          <stop stopColor="#79caff" />
          <stop offset=".52" stopColor="#2477fe" />
          <stop offset="1" stopColor="#1235d0" />
        </linearGradient>
        <g id={`${id}-layer`} strokeLinejoin="round">
          <path d="M-98 0 0 50 98 0v19L0 69l-98-50Z" fill="#1151e9" />
          <path d="M0 50 98 0v19L0 69Z" fill="#102caa" />
          <path
            d="M0-50 98 0 0 50-98 0Z"
            fill={`url(#${id})`}
            stroke="#9cdfff"
          />
          <path
            d="m-84 16 24 12"
            stroke="#90d5ff"
            strokeWidth="3"
            strokeLinecap="round"
          />
          <circle cx="82" cy="18" r="2" fill="#72fff4" />
        </g>
      </defs>
      <g className={motion.network} stroke="#98b9f4" strokeLinejoin="round">
        <path d="m-20 45 365 187q10 5 20 0L660 81M-20 100l294 150q10 5 20 0L660 63" />
        <path d="m-20 318 278-142m401 117L376 148M50 350l222-113m278 113L370 258" />
        <path d="M-20 240 410 21M195 20l461 235" strokeDasharray="4 6" />
        <g stroke="#3b7dff" strokeWidth="2">
          <path
            className={motion.link}
            pathLength="1"
            d="M320 310Q312.5 310 305 306L-10 145"
          />
          <path
            className={motion.link}
            pathLength="1"
            d="M320 310Q327.5 310 335 306L650 145"
          />
        </g>
        <path d="M-10 170 305 331q15 8 30 0l315-161" />
      </g>
      {[
        [117, 210],
        [519, 212],
        [459, 103],
        [177, 108],
      ].map(([x, y]) => (
        <g
          key={x}
          className={motion.node}
          transform={`translate(${x} ${y})`}
          stroke="#94b7fc"
          strokeLinejoin="round"
        >
          <path d="m-37 0 37-19L37 0v10L0 29l-37-19Z" fill="#c7dcff" />
          <path d="m-37 0 37-19L37 0 0 19Z" fill="white" />
          <ellipse rx="9" ry="5" fill="#226bff" stroke="none" />
          <ellipse className={motion.ring} rx="18" ry="10" />
        </g>
      ))}
      <g transform="translate(320 185)">
        <path d="m-126 31 126-64 126 64L0 95Z" fill="#306cff" opacity=".14" />
        <use className={motion.layer} href={`#${id}-layer`} />
        <use
          className={motion.layer}
          style={{ animationDelay: "140ms" }}
          href={`#${id}-layer`}
          y="-41"
        />
        <g className={motion.layer} style={{ animationDelay: "280ms" }}>
          <use href={`#${id}-layer`} y="-82" />
          <path d="m0-132 98 50L0-32l-98-50Z" fill="white" stroke="#82baff" />
          <image
            href="/ploydok-mark.png"
            x="-35"
            y="-35"
            width="70"
            height="70"
            transform="matrix(.95 .48 -.95 .48 0 -82)"
          />
        </g>
      </g>
    </svg>
  )
}

export function MidnightSky(): React.JSX.Element {
  const id = React.useId()
  return (
    <svg
      viewBox="0 0 1440 900"
      preserveAspectRatio="none"
      className="pointer-events-none absolute inset-0 size-full"
      fill="none"
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={id}>
          <stop stopColor="#4786ff" />
          <stop offset=".37" stopColor="#3674ff" stopOpacity="0" />
          <stop offset=".63" stopColor="#608cff" stopOpacity="0" />
          <stop offset="1" stopColor="#75d9ff" />
        </linearGradient>
      </defs>
      <g stroke={`url(#${id})`} strokeOpacity=".48">
        {Array.from({ length: 36 }, (_, i) => (
          <path
            key={i}
            className={loginMotion.wave}
            style={{ animationDelay: `${i * 14}ms` }}
            d={`M-20 ${260 + i * 15} C310 ${180 + i * 9} 290 ${880 - i * 4} 720 680 S1130 ${100 + i * 15} 1460 ${350 + i * 5}`}
          />
        ))}
      </g>
    </svg>
  )
}
