// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { useTranslation } from "react-i18next"
import {
  RiArrowRightUpLine,
  RiCheckLine,
  RiFileCopyLine,
} from "@remixicon/react"
import {
  CLOUDFLARE_SCOPE_PICKER,
  CloudflareOAuthClientSchema,
} from "@ploydok/shared"
import { Badge } from "@workspace/ui/components/badge"
import { Button } from "@workspace/ui/components/button"
import {
  Stepper,
  StepperIndicator,
  StepperItem,
  StepperNav,
  StepperSeparator,
  StepperTitle,
} from "@workspace/ui/components/stepper"
import { cn } from "@workspace/ui/lib/utils"
import { copyToClipboard, notifyCopyFailed } from "../../lib/clipboard"
import { useSaveCloudflareOAuthClient } from "../../lib/cloudflare"
import { Problem, TextField } from "./Controls"
import { Row } from "./Section"
import type { CloudflareOAuthClient } from "@ploydok/shared"

const LOOPBACK = ["localhost", "127.0.0.1", "[::1]"]
// Same order as the screens of Cloudflare's own form.
const STEPS = ["configure", "scopes", "check"] as const
const SETTINGS = [
  ["name", "Ploydok"],
  ["response", "Code"],
  ["grants", "Authorization Code, Refresh Token"],
  ["auth", "Client Secret Basic"],
] as const
const scopes = Object.entries(CLOUDFLARE_SCOPE_PICKER)

function Progress({ step }: { step: number }) {
  const { t } = useTranslation("cloudflare")
  return (
    <Stepper value={step}>
      <StepperNav aria-label={t("client.progress")}>
        {STEPS.map((name, index) => {
          const done = index + 1 < step
          const current = index + 1 === step
          return (
            <StepperItem
              key={name}
              step={index + 1}
              aria-current={current ? "step" : undefined}
              className="gap-2"
            >
              <StepperIndicator
                className={cn(
                  "size-6 text-xs font-medium",
                  done && "border-foreground bg-foreground text-background",
                  current && "border-foreground",
                  !done &&
                    !current &&
                    "border-muted-foreground/40 text-muted-foreground"
                )}
              >
                {done ? (
                  <RiCheckLine aria-hidden="true" className="size-3.5" />
                ) : (
                  index + 1
                )}
              </StepperIndicator>
              <StepperTitle
                className={cn(
                  !current && "text-muted-foreground max-sm:sr-only"
                )}
              >
                {t("client.step." + name)}
              </StepperTitle>
              {index < STEPS.length - 1 && (
                <StepperSeparator className="min-w-4" />
              )}
            </StepperItem>
          )
        })}
      </StepperNav>
    </Stepper>
  )
}

function CopyButton({
  label,
  value,
  iconOnly = false,
}: {
  label: string
  value: string
  iconOnly?: boolean
}) {
  const { t } = useTranslation("common")
  const [copied, setCopied] = React.useState(false)
  React.useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 2_000)
    return () => clearTimeout(timer)
  }, [copied])
  return (
    <Button
      type="button"
      size={iconOnly ? "icon-sm" : "sm"}
      variant={iconOnly ? "ghost" : "outline"}
      onClick={() =>
        void copyToClipboard(value)
          .then(() => setCopied(true))
          .catch(notifyCopyFailed)
      }
    >
      {copied ? (
        <RiCheckLine aria-hidden="true" />
      ) : (
        <RiFileCopyLine aria-hidden="true" />
      )}
      <span aria-live="polite" className={cn(iconOnly && "sr-only")}>
        {t(copied ? "copied" : "copy")}
      </span>
      <span className="sr-only">{label}</span>
    </Button>
  )
}

/** The one-time registration, one step at a time. */
export function OAuthClientForm({
  client,
  credentialsOnly = false,
  onSaved,
  onCancel,
}: {
  client: CloudflareOAuthClient
  /** Starts on the last step: the client already exists at Cloudflare. */
  credentialsOnly?: boolean
  onSaved: () => void
  onCancel?: () => void
}) {
  const { t } = useTranslation(["cloudflare", "common"])
  const save = useSaveCloudflareOAuthClient()
  const [step, setStep] = React.useState(credentialsOnly ? STEPS.length : 1)
  const [id, setId] = React.useState(client.clientId ?? "")
  const [secret, setSecret] = React.useState("")
  const input = CloudflareOAuthClientSchema.safeParse({
    client_id: id,
    client_secret: secret,
  })
  const redirect = new URL(client.redirectUri)
  const insecure =
    redirect.protocol !== "https:" && !LOOPBACK.includes(redirect.hostname)
  const last = step === STEPS.length
  return (
    <form
      className="space-y-6"
      onSubmit={(event) => {
        event.preventDefault()
        if (!last) {
          setStep(step + 1)
          return
        }
        if (!input.success || save.isPending) return
        // Saving refreshes the page, which can unmount this form: a `mutate`
        // callback would then be dropped. The error shows through save.error.
        save.mutateAsync(input.data).then(onSaved, () => undefined)
      }}
    >
      <Progress step={step} />
      <div className="space-y-4">
        <p className="text-sm leading-6 text-muted-foreground">
          {t("client.stepHint." + STEPS[step - 1], { total: scopes.length })}
        </p>
        {step === 1 && (
          <>
            <div className="space-y-3 rounded-xl bg-panel-inset p-4">
              {SETTINGS.map(([name, value]) => (
                <Row key={name} label={t("client." + name)}>
                  <span className="text-muted-foreground">{value}</span>
                </Row>
              ))}
              <Row label={t("client.redirect")}>
                <code className="min-w-0 font-mono text-xs break-all text-muted-foreground">
                  {client.redirectUri}
                </code>
                <CopyButton
                  label={t("client.redirect")}
                  value={client.redirectUri}
                />
              </Row>
              <Row label={t("client.clientUrl")}>
                <span className="text-muted-foreground">
                  {t("client.leaveEmpty")}
                </span>
              </Row>
            </div>
            {insecure && (
              <p role="alert" className="text-sm text-destructive">
                {t("client.httpsOnly")}
              </p>
            )}
          </>
        )}
        {step === 2 && (
          <>
            <ul className="space-y-1 rounded-xl bg-panel-inset px-4 py-3 text-sm leading-5">
              {scopes.map(([scope, { name, box, optional }]) => (
                <li key={scope} className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 font-medium">{name}</span>
                  {optional && (
                    <span className="text-xs text-muted-foreground">
                      {t("client.optional")}
                    </span>
                  )}
                  <Badge variant="secondary">{box}</Badge>
                  <CopyButton iconOnly label={name} value={name} />
                </li>
              ))}
            </ul>
            <p className="text-[13px] leading-5 text-pretty text-muted-foreground">
              {t("client.visibility")}
            </p>
          </>
        )}
        {step === 3 && (
          <>
            <TextField
              label={t("client.id")}
              autoComplete="off"
              spellCheck={false}
              required
              disabled={save.isPending}
              value={id}
              onChange={(event) => {
                setId(event.target.value)
                save.reset()
              }}
            />
            <TextField
              label={t("client.secret")}
              type="password"
              autoComplete="new-password"
              required
              disabled={save.isPending}
              value={secret}
              hint={t("tokenHint")}
              onChange={(event) => {
                setSecret(event.target.value)
                save.reset()
              }}
            />
            <Problem error={save.error} />
          </>
        )}
      </div>
      <div className="flex flex-wrap items-center justify-end gap-2">
        {step === 1 && (
          <Button asChild variant="outline" className="mr-auto">
            <a
              href="https://dash.cloudflare.com/?to=/:account/oauth-clients"
              target="_blank"
              rel="noopener noreferrer"
            >
              {t("client.open")} <RiArrowRightUpLine aria-hidden="true" />
            </a>
          </Button>
        )}
        {(step > 1 || onCancel) && (
          <Button
            type="button"
            variant="outline"
            disabled={save.isPending}
            onClick={() => (step > 1 ? setStep(step - 1) : onCancel?.())}
          >
            {t(step > 1 ? "common:back" : "common:cancel")}
          </Button>
        )}
        <Button
          key={last ? "save" : "next"}
          type="submit"
          disabled={last && !input.success}
          loading={save.isPending}
        >
          {t(last ? "client.save" : "common:continue")}
        </Button>
      </div>
    </form>
  )
}
