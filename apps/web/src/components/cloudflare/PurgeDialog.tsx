// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { useTranslation } from "react-i18next"
import { CloudflarePurgeSchema } from "@ploydok/shared"
import { Label } from "@workspace/ui/components/label"
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@workspace/ui/components/tabs"
import { Textarea } from "@workspace/ui/components/textarea"
import { usePurgeAppCloudflareCdn } from "../../lib/apps/hooks"
import { Confirmation } from "./Controls"

/** One path per line. An address copied from the browser is accepted too. */
function toPaths(value: string, host: string): Array<string> {
  return value
    .split(/\s+/)
    .filter(Boolean)
    .map((line) =>
      [`https://${host}/`, `http://${host}/`, `${host}/`].reduce(
        (path, prefix) =>
          path.startsWith(prefix) ? path.slice(prefix.length - 1) : path,
        line
      )
    )
}

export function PurgeDialog({
  appId,
  host,
  onClose,
  onPurged,
  returnFocus,
}: {
  appId: string
  host: string
  onClose: () => void
  onPurged?: () => void
  returnFocus?: React.RefObject<HTMLElement | null>
}): React.JSX.Element {
  const { t } = useTranslation("cloudflare")
  const id = React.useId()
  const purge = usePurgeAppCloudflareCdn(appId)
  const [scope, setScope] = React.useState("all")
  const [text, setText] = React.useState("")
  const [invalid, setInvalid] = React.useState(false)

  const submit = () => {
    const input = scope === "all" ? {} : { paths: toPaths(text, host) }
    if (!CloudflarePurgeSchema.safeParse(input).success) {
      setInvalid(true)
      return
    }
    purge.mutate(input, {
      onSuccess: () => {
        onClose()
        onPurged?.()
      },
    })
  }

  return (
    <Confirmation
      returnFocus={returnFocus}
      title={t("apps.purge")}
      description={t("purge.hint", { host })}
      confirm={t("apps.purge")}
      pending={purge.isPending}
      error={purge.error}
      onClose={onClose}
      onConfirm={submit}
    >
      <Tabs value={scope} onValueChange={setScope}>
        <TabsList>
          <TabsTrigger value="all">{t("purge.all")}</TabsTrigger>
          <TabsTrigger value="paths">{t("purge.paths")}</TabsTrigger>
        </TabsList>
        <TabsContent value="all">
          <p className="text-sm text-muted-foreground">{t("purge.allHint")}</p>
        </TabsContent>
        <TabsContent value="paths" className="space-y-2">
          <Label htmlFor={id}>{t("purge.pathsLabel")}</Label>
          <Textarea
            id={id}
            value={text}
            placeholder={"/images/logo.png\n/assets/*"}
            className="min-h-24 font-mono text-sm"
            aria-invalid={invalid}
            aria-describedby={id + "-hint"}
            onChange={(event) => {
              setText(event.target.value)
              setInvalid(false)
            }}
          />
          <p
            id={id + "-hint"}
            role={invalid ? "alert" : undefined}
            className={
              invalid
                ? "text-xs text-destructive"
                : "text-xs text-muted-foreground"
            }
          >
            {t(invalid ? "purge.invalid" : "purge.pathsHint")}
          </p>
        </TabsContent>
      </Tabs>
    </Confirmation>
  )
}
