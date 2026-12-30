// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { useTranslation } from "react-i18next"
import { Button } from "@workspace/ui/components/button"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@workspace/ui/components/card"
import { Skeleton } from "@workspace/ui/components/skeleton"
import { useProtection } from "../../lib/protection"
import { BasicAuthForm } from "../protection/BasicAuthForm"
import { IpAllowlistForm } from "../protection/IpAllowlistForm"
import { RateLimitForm } from "../protection/RateLimitForm"

export function ProtectionSection({
  appId,
}: {
  appId: string
}): React.JSX.Element {
  const { t } = useTranslation(["apps", "common"])
  const { data, error, isFetching, refetch } = useProtection(appId)

  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <h2>{t("domains.protectionSection")}</h2>
        </CardTitle>
        <CardDescription>{t("domains.protectionSectionHint")}</CardDescription>
      </CardHeader>
      <CardContent>
        {data ? (
          <div className="divide-y divide-border rounded-lg bg-panel-inset px-3 shadow-[0_1px_1px_0_#0000000d] dark:shadow-[0_1px_1px_0_#00000024]">
            <BasicAuthForm appId={appId} />
            <IpAllowlistForm appId={appId} />
            <RateLimitForm appId={appId} />
          </div>
        ) : error ? (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-panel-inset p-3 text-sm text-destructive"
          >
            {error.message}
            <Button
              size="sm"
              variant="outline"
              loading={isFetching}
              onClick={() => void refetch()}
            >
              {t("common:retry")}
            </Button>
          </div>
        ) : (
          <Skeleton aria-busy="true" className="h-48 rounded-lg" />
        )}
      </CardContent>
    </Card>
  )
}
