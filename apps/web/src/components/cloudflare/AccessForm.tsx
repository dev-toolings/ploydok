// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { useTranslation } from "react-i18next"
import { RiArrowRightLine } from "@remixicon/react"
import { CloudflareFeatureSchema } from "@ploydok/shared"
import { Button } from "@workspace/ui/components/button"
import { Checkbox } from "@workspace/ui/components/checkbox"
import { Label } from "@workspace/ui/components/label"
import { requestCloudflareAccess } from "../../lib/cloudflare"
import { usePendingAction } from "../../lib/hooks/use-pending-action"
import { Problem } from "./Controls"
import type { CloudflareFeature } from "@ploydok/shared"

const features = CloudflareFeatureSchema.options

/** The owner picks the access. Only these scopes are asked at Cloudflare. */
export function AccessForm({
  org,
  initial,
  submit,
  requireChange = false,
}: {
  org: string
  initial: Array<CloudflareFeature>
  submit: string
  /** An active grant has nothing to renew until the choice differs. */
  requireChange?: boolean
}) {
  const { t } = useTranslation("cloudflare")
  const id = React.useId()
  const [chosen, setChosen] = React.useState(initial)
  const [error, setError] = React.useState<unknown>(null)
  const changed = features.some(
    (feature) => chosen.includes(feature) !== initial.includes(feature)
  )
  // Stays pending until the browser leaves for Cloudflare.
  const { pending, run } = usePendingAction(
    async () => {
      window.location.assign(await requestCloudflareAccess(org, chosen))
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
        <ul className="space-y-4">
          {features.map((feature) => {
            const required = feature === "dns"
            const field = id + feature
            return (
              <li key={feature} className="flex items-start gap-3">
                <Checkbox
                  id={field}
                  className="mt-0.5"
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
                <div className="min-w-0 space-y-1">
                  <Label htmlFor={field} className="leading-5">
                    {t(`feature.${feature}.title`)}
                    {required && (
                      <span className="font-normal text-muted-foreground">
                        {t("oauth.always")}
                      </span>
                    )}
                  </Label>
                  <p
                    id={field + "-hint"}
                    className="text-[13px] leading-5 text-muted-foreground"
                  >
                    {t(`feature.${feature}.hint`)}
                  </p>
                </div>
              </li>
            )
          })}
        </ul>
      </fieldset>
      <Problem error={error} />
      <Button
        type="submit"
        loading={pending}
        disabled={requireChange && !changed}
      >
        {submit}
        <RiArrowRightLine aria-hidden="true" />
      </Button>
    </form>
  )
}
