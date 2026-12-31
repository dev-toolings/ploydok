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
      className={iconOnly ? "max-sm:size-11" : "max-sm:min-h-11"}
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

function Configuration({ client }: { client: CloudflareOAuthClient }) {
  const { t } = useTranslation("cloudflare")
  const redirect = new URL(client.redirectUri)
  const insecure =
    redirect.protocol !== "https:" && !LOOPBACK.includes(redirect.hostname)
  return (
    <>
      <p className="text-muted-foreground">{t("client.stepHint.configure")}</p>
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
          <CopyButton label={t("client.redirect")} value={client.redirectUri} />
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
  )
}

function Permissions() {
  const { t } = useTranslation("cloudflare")
  return (
    <>
      <p className="text-muted-foreground">
        {t("client.stepHint.scopes", { total: scopes.length })}
      </p>
      {[false, true].map((optional) => (
        <section key={String(optional)} className="space-y-2">
          <h4 className="font-medium">
            {t(optional ? "onboarding.optional" : "onboarding.required")}
          </h4>
          <ul className="divide-y divide-border rounded-xl bg-panel-inset px-3 text-sm">
            {scopes
              .filter(([, item]) => !!item.optional === optional)
              .map(([scope, { name, box }]) => (
                <li key={scope} className="flex items-center gap-2 py-1">
                  <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                    {name}
                  </span>
                  <Badge variant="secondary">{box}</Badge>
                  <CopyButton iconOnly label={name} value={name} />
                </li>
              ))}
          </ul>
        </section>
      ))}
      <p>{t("onboarding.requiredHint")}</p>
      <p className="text-[13px] leading-5 text-pretty text-muted-foreground">
        {t("client.visibility")}
      </p>
    </>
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
  /** An existing client only needs new credentials. */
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
  const issues = input.error?.issues
  const changed = !!id.trim() && id.trim() !== client.clientId
  const panel = React.useRef<HTMLDivElement>(null)
  function changeStep(next: number) {
    setStep(next)
    if (panel.current) {
      panel.current.scrollTop = 0
      panel.current.focus()
    }
  }
  const last = step === STEPS.length
  return (
    <form
      className="flex min-h-0 flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault()
        if (!last) {
          changeStep(step + 1)
          return
        }
        if (!input.success || save.isPending) return
        // Saving refreshes the page, which can unmount this form: a `mutate`
        // callback would then be dropped. The error shows through save.error.
        save.mutateAsync(input.data).then(onSaved, () => undefined)
      }}
    >
      <div
        ref={panel}
        tabIndex={-1}
        className="min-h-0 space-y-4 overflow-y-auto overscroll-contain rounded-2xl bg-panel p-3 outline-none sm:p-4"
      >
        {!credentialsOnly && (
          <h3
            aria-live="polite"
            className="flex flex-wrap items-center justify-between gap-1 font-medium"
          >
            {t("client.step." + STEPS[step - 1])}
            <span className="text-xs font-normal text-muted-foreground">
              {t("onboarding.progress", { step, total: STEPS.length })}
            </span>
          </h3>
        )}
        <Button asChild variant="outline" className="max-sm:min-h-11">
          <a
            href="https://dash.cloudflare.com/?to=/:account/oauth-clients"
            target="_blank"
            rel="noopener noreferrer"
          >
            {t("client.open")} <RiArrowRightUpLine aria-hidden="true" />
          </a>
        </Button>

        {step === 1 && <Configuration client={client} />}
        {step === 2 && <Permissions />}
        {last && (
          <>
            {!credentialsOnly && <p>{t("client.stepHint.check")}</p>}
            <p className="text-muted-foreground">{t("onboarding.method")}</p>
            <TextField
              label={t("client.id")}
              autoComplete="off"
              spellCheck={false}
              required
              disabled={save.isPending}
              name="client_id"
              className="max-sm:h-11"
              error={
                id && issues?.some((issue) => issue.path[0] === "client_id")
                  ? t("onboarding.invalidId")
                  : undefined
              }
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
              name="client_secret"
              className="max-sm:h-11"
              error={
                secret &&
                issues?.some((issue) => issue.path[0] === "client_secret")
                  ? t("onboarding.invalidSecret")
                  : undefined
              }
              value={secret}
              hint={t("tokenHint")}
              onChange={(event) => {
                setSecret(event.target.value)
                save.reset()
              }}
            />
            {credentialsOnly && (
              <>
                <p
                  role="status"
                  className={cn("text-sm", changed && "font-medium")}
                >
                  {t(changed ? "onboarding.changedId" : "onboarding.sameId")}
                </p>
                <details className="space-y-4">
                  <summary className="cursor-pointer py-2 font-medium">
                    {t("onboarding.guide")}
                  </summary>
                  <Configuration client={client} />
                  <Permissions />
                  <p>{t("client.stepHint.check")}</p>
                </details>
              </>
            )}
            <Problem error={save.error} />
          </>
        )}
      </div>
      <div className="flex flex-wrap items-center justify-end gap-2 max-sm:[&>button]:min-h-11">
        {((!credentialsOnly && step > 1) || onCancel) && (
          <Button
            type="button"
            variant="outline"
            disabled={save.isPending}
            onClick={() =>
              !credentialsOnly && step > 1 ? changeStep(step - 1) : onCancel?.()
            }
          >
            {t(!credentialsOnly && step > 1 ? "common:back" : "common:cancel")}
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
