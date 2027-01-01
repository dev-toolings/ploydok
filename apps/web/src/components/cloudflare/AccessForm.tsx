// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { useTranslation } from "react-i18next"
import {
  RiArrowRightLine,
  RiArrowRightUpLine,
  RiFileCopyLine,
} from "@remixicon/react"
import { CloudflareFeatureSchema } from "@ploydok/shared"
import { Button } from "@workspace/ui/components/button"
import { Checkbox } from "@workspace/ui/components/checkbox"
import { Label } from "@workspace/ui/components/label"
import { copyToClipboard, notifyCopyFailed } from "../../lib/clipboard"
import { requestCloudflareAccess } from "../../lib/cloudflare"
import { usePendingAction } from "../../lib/hooks/use-pending-action"
import { Problem } from "./Controls"
import type { CloudflareTab } from "../../lib/cloudflare"
import type { CloudflareFeature } from "@ploydok/shared"

const features = CloudflareFeatureSchema.options
const OAUTH_CLIENTS_URL =
  "https://dash.cloudflare.com/?to=/:account/oauth-clients"

/** The owner picks the access. Only these scopes are asked at Cloudflare. */
export function AccessForm({
  org,
  initial,
  submit,
  requireChange = false,
  requested,
  returnTo,
}: {
  org: string
  initial: Array<CloudflareFeature>
  submit: string
  requested?: CloudflareFeature
  returnTo?: CloudflareTab
  /** An active grant has nothing to renew until the choice differs. */
  requireChange?: boolean
}) {
  const { t } = useTranslation(["cloudflare", "common"])
  const id = React.useId()
  const [chosen, setChosen] = React.useState(() =>
    requested && !initial.includes(requested)
      ? [...initial, requested]
      : initial
  )
  const ordered = requested
    ? [requested, ...features.filter((feature) => feature !== requested)]
    : features
  const [error, setError] = React.useState<unknown>(null)
  const [copied, setCopied] = React.useState(false)
  const redirect = new URL(
    "/cloudflare/callback",
    window.location.origin
  ).toString()
  const changed = features.some(
    (feature) => chosen.includes(feature) !== initial.includes(feature)
  )
  React.useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 2_000)
    return () => clearTimeout(timer)
  }, [copied])
  // Stays pending until the browser leaves for Cloudflare.
  const { pending, run } = usePendingAction(
    async () => {
      window.location.assign(
        await requestCloudflareAccess(org, chosen, returnTo)
      )
    },
    { keepPendingOnSuccess: true, onError: setError }
  )
  return (
    <form
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault()
        setError(null)
        run().catch(() => undefined)
      }}
    >
      <fieldset disabled={pending}>
        <legend className="sr-only">{t("oauth.legend")}</legend>
        <ul className="divide-y divide-border rounded-xl bg-panel-inset px-3">
          {ordered.map((feature) => {
            const required = feature === "dns"
            const field = id + feature
            return (
              <li key={feature} className="flex items-start gap-3 py-3">
                <Checkbox
                  id={field}
                  className="mt-0.5"
                  aria-labelledby={field + "-label"}
                  aria-describedby={field + "-hint"}
                  checked={required || chosen.includes(feature)}
                  disabled={required || pending}
                  onCheckedChange={(checked) =>
                    setChosen(
                      checked === true
                        ? [...chosen, feature]
                        : chosen.filter((other) => other !== feature)
                    )
                  }
                />
                <Label
                  htmlFor={field}
                  className="block min-w-0 flex-1 cursor-pointer space-y-0.5 peer-disabled:opacity-100"
                >
                  <span
                    id={field + "-label"}
                    className="flex flex-wrap items-center gap-x-1.5 leading-5"
                  >
                    {t(`feature.${feature}.title`)}
                    {required && (
                      <span className="font-normal text-muted-foreground">
                        {t("oauth.always")}
                      </span>
                    )}
                  </span>
                  <span
                    id={field + "-hint"}
                    className="block text-[13px] leading-5 font-normal text-muted-foreground"
                  >
                    {t(`feature.${feature}.hint`)}
                  </span>
                </Label>
              </li>
            )
          })}
        </ul>
      </fieldset>
      <div className="space-y-2 rounded-xl bg-panel-inset p-3">
        <p className="text-xs leading-5 text-muted-foreground">
          {t("oauth.redirectHint")}
        </p>
        <div className="flex min-w-0 items-start gap-2">
          <code className="min-w-0 flex-1 font-mono text-xs break-all">
            {redirect}
          </code>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="max-sm:min-h-11"
            onClick={() =>
              void copyToClipboard(redirect)
                .then(() => setCopied(true))
                .catch(notifyCopyFailed)
            }
          >
            <RiFileCopyLine aria-hidden="true" />
            {t(copied ? "common:copied" : "common:copy")}
          </Button>
        </div>
        <Button asChild variant="outline" className="max-sm:min-h-11">
          <a href={OAUTH_CLIENTS_URL} target="_blank" rel="noopener noreferrer">
            {t("oauth.openClients")}
            <RiArrowRightUpLine aria-hidden="true" />
          </a>
        </Button>
      </div>
      <Problem error={error} />
      <Button
        type="submit"
        className="h-auto min-h-8 max-w-full py-1.5 whitespace-normal max-sm:min-h-11"
        loading={pending}
        disabled={requireChange && !changed}
      >
        {submit}
        <RiArrowRightLine aria-hidden="true" />
      </Button>
    </form>
  )
}
