// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { Link, useRouterState } from "@tanstack/react-router"
import {
  RiHome4Line,
  RiLoginBoxLine,
  RiRefreshLine,
  RiShieldKeyholeLine,
} from "@remixicon/react"
import { useTranslation } from "react-i18next"
import { Button } from "@workspace/ui/components/button"
import { usePendingAction } from "../../lib/hooks/use-pending-action"
import i18n from "../../lib/i18n"
import { ErrorSurface } from "./ErrorSurface"

// ---------------------------------------------------------------------------
// Props
// ---------------------------------------------------------------------------

export interface ApiErrorStateProps {
  code?: string
  status?: number
  requestId?: string
  onRetry?: () => void | Promise<void>
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// The page never interpolates a raw server error or a network diagnostic.
function errorKey(code?: string, status?: number): string {
  if (code === "SECOND_FACTOR_REQUIRED") return "secondFactorRequired"
  if (code === "BACKEND_UNAVAILABLE") return "backendUnavailable"
  if (code === "ROUTE_ASSET_UNAVAILABLE") return "pageUnavailable"
  switch (status) {
    case 400:
      return "badRequest"
    case 401:
      return "notSignedIn"
    case 403:
      return "forbidden"
    case 404:
      return "notFound"
    case 408:
      return "timeout"
    case 409:
      return "conflict"
    case 422:
      return "invalidData"
    case 429:
      return "rateLimited"
    case 500:
      return code ? "internalError" : "somethingBroke"
    case 502:
      return "badGateway"
    case 503:
      return code ? "serviceUnavailable" : "somethingBroke"
    case 504:
      return "gatewayTimeout"
  }
  if (status !== undefined && status >= 500) return "somethingBroke"
  if (status !== undefined && status >= 400) return "unavailableRequest"
  return "somethingWentWrong"
}

export function titleForStatus(code?: string, status?: number): string {
  return i18n.t(`errors:${errorKey(code, status)}`)
}

function bodyKey(code?: string, status?: number): string {
  if (code === "SECOND_FACTOR_REQUIRED") return "secondFactorBody"
  if (code === "BACKEND_UNAVAILABLE") return "backendUnavailableBody"
  if (code === "ROUTE_ASSET_UNAVAILABLE") return "routeAssetUnavailable"
  if (status === 503) return "serviceUnavailableBody"
  if (status === 500) return "somethingBrokeBody"
  if (!status || status < 400) return "unexpected"
  return errorKey(code, status) + "Body"
}

// A client error (bad id, missing rights) fails the same way on every retry.
export function isRetryable(code?: string, status?: number): boolean {
  if (code === "BACKEND_UNAVAILABLE") return true
  if (status === undefined || status === 408 || status === 429) return true
  return status >= 500
}


// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function ApiErrorState({
  code,
  status,
  requestId,
  onRetry,
}: ApiErrorStateProps): React.JSX.Element {
  const { t } = useTranslation("errors")
  const pathname = useRouterState({
    select: (state) => state.location.pathname,
  })
  const secondFactor = code === "SECOND_FACTOR_REQUIRED"
  const signIn = !secondFactor && status === 401
  const canRetry =
    !!onRetry && !secondFactor && !signIn && isRetryable(code, status)
  const [failed, setFailed] = React.useState(false)
  const retry = usePendingAction(async () => {
    setFailed(false)
    try {
      await onRetry?.()
    } catch {
      setFailed(true)
    }
  })
  // Only render Ploydok’s short request identifier, never raw HTTP text.
  const reference =
    status &&
    status >= 500 &&
    requestId &&
    /^[A-Za-z0-9_-]{12}$/.test(requestId)
      ? requestId
      : null

  return (
    <ErrorSurface
      status={status}
      title={titleForStatus(code, status)}
      description={t(bodyKey(code, status))}
      details={
        failed || reference ? (
          <div className="space-y-2 text-center text-muted-foreground">
            {failed && (
              <p role="status" className="text-balance whitespace-pre-line">
                {t("retryFailed")}
              </p>
            )}
            {reference && (
              <p>
                {t("requestId")} <code className="font-mono">{reference}</code>
              </p>
            )}
          </div>
        ) : null
      }
      actions={
        <>
          {secondFactor && (
            <Button size="lg" asChild>
              <Link to="/settings/security/passkey">
                <RiShieldKeyholeLine aria-hidden="true" />
                {t("configure")}
              </Link>
            </Button>
          )}
          {signIn && (
            <Button size="lg" asChild>
              <Link to="/login" search={{ redirect: pathname }}>
                <RiLoginBoxLine aria-hidden="true" />
                {t("auth:login.signIn")}
              </Link>
            </Button>
          )}
          {canRetry && (
            <Button
              size="lg"
              type="button"
              loading={retry.pending}
              onClick={() => void retry.run()}
            >
              <RiRefreshLine aria-hidden="true" />
              {retry.pending ? t("retrying") : t("common:retry")}
            </Button>
          )}
          <Button
            size="lg"
            variant={canRetry || secondFactor || signIn ? "outline" : "default"}
            asChild
          >
            <Link
              to="/dashboard"
              reloadDocument={code === "BACKEND_UNAVAILABLE"}
            >
              <RiHome4Line aria-hidden="true" />
              {t("common:goHome")}
            </Link>
          </Button>
        </>
      }
    />
  )
}
