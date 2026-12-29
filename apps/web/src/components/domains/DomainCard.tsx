// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { useTranslation } from "react-i18next"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@workspace/ui/components/alert-dialog"
import { Badge } from "@workspace/ui/components/badge"
import { Button } from "@workspace/ui/components/button"
import {
  RiDeleteBinLine,
  RiExternalLinkLine,
  RiFileCopyLine,
  RiLoopRightLine,
  RiShieldKeyholeLine,
  RiShuffleLine,
} from "@remixicon/react"
import { toast } from "sonner"
import { copyToClipboard, notifyCopyFailed } from "../../lib/clipboard"
import type { Domain, DomainAccess, TlsStatus } from "../../lib/domains"

// ---------------------------------------------------------------------------
// TLS status badge
// ---------------------------------------------------------------------------

function TlsBadge({ status }: { status: TlsStatus }): React.JSX.Element {
  const { t } = useTranslation("apps")
  if (status === "not_required") {
    return <span className="text-xs text-muted-foreground">{t("routing.tlsStatus.not_required")}</span>
  }
  if (status === "issued") {
    return <Badge variant="success">{t("domains.issued")}</Badge>
  }
  if (status === "failed") {
    return <Badge variant="destructive">{t("domains.failed")}</Badge>
  }
  return <Badge variant="warning">{t("domains.pending")}</Badge>
}

// ---------------------------------------------------------------------------
// DomainCard
// ---------------------------------------------------------------------------

/** Nothing to show until DNS gives a public answer. */
export function AccessBadge({
  access,
}: {
  access: DomainAccess | undefined
}): React.JSX.Element | null {
  const { t } = useTranslation("apps")
  if (!access || access === "unknown") return null
  return (
    <Badge variant="outline" title={t(`domains.accessHint.${access}`)}>
      {t(`domains.access.${access}`)}
    </Badge>
  )
}

export interface DomainCardProps {
  domain: Domain
  access: DomainAccess | undefined
  onDelete: (domainId: string) => void
  onRetry: (domainId: string) => void
  onSwitchMode: (domainId: string) => void
  isDeleting?: boolean
  isRetrying?: boolean
  lockReason?: string
}

export function DomainCard({
  domain,
  access,
  onDelete,
  onRetry,
  onSwitchMode,
  isDeleting,
  isRetrying,
  lockReason,
}: DomainCardProps): React.JSX.Element {
  const { t } = useTranslation(["apps", "common"])
  const verificationHost = domain.hostname.replace(/^\*\./, "")
  const verificationName = `_ploydok-verify.${verificationHost}`
  const actionLocked = Boolean(lockReason)
  const unverified =
    domain.tlsStatus !== "issued" && domain.tlsStatus !== "not_required"

  async function copyTxtValue(value: string, label: string) {
    try {
      await copyToClipboard(value)
      toast.success(t("domains.copied", { label }))
    } catch {
      notifyCopyFailed()
    }
  }

  return (
    <div className="flex flex-col gap-3 px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          {domain.tlsStatus === "issued" && !domain.hostname.startsWith("*.") ? (
            <a
              className="inline-flex min-w-0 items-center gap-1.5 text-sm font-medium hover:underline"
              href={`https://${domain.hostname}`}
              target="_blank"
              rel="noopener noreferrer"
            >
              <span className="min-w-0 break-all">{domain.hostname}</span>
              <RiExternalLinkLine
                className="size-3.5 shrink-0 text-muted-foreground"
                aria-hidden="true"
              />
            </a>
          ) : (
            <span className="min-w-0 text-sm font-medium break-all">
              {domain.hostname}
            </span>
          )}
          <span className="text-xs text-muted-foreground">
            {domain.tlsMode === "dns01"
              ? t("domains.dns01Short")
              : t("domains.http01Short")}
            {domain.dns01Provider === "cloudflare" &&
              ` · ${t("domains.cloudflare")}`}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <span className="mr-2 inline-flex gap-1.5">
            <AccessBadge access={access} />
            <TlsBadge status={domain.tlsStatus} />
          </span>

          {unverified && (
            <Button
              size="icon-sm"
              variant="ghost"
              loading={isRetrying}
              disabled={actionLocked}
              onClick={() => onRetry(domain.id)}
              title={lockReason ?? t("domains.recheckVerification")}
              aria-label={`${t("domains.recheckVerificationSr")}: ${domain.hostname}`}
            >
              <RiLoopRightLine className="size-4" aria-hidden="true" />
            </Button>
          )}

          <Button
            size="icon-sm"
            variant="ghost"
            disabled={actionLocked}
            onClick={() => onSwitchMode(domain.id)}
            title={lockReason ?? t("domains.switchTls")}
            aria-label={`${t("domains.switchTls")}: ${domain.hostname}`}
          >
            <RiShuffleLine className="size-4" aria-hidden="true" />
          </Button>

          <AlertDialog>
            <AlertDialogTrigger asChild>
              <Button
                size="icon-sm"
                variant="ghost"
                className="text-destructive hover:text-destructive"
                loading={isDeleting}
                disabled={actionLocked}
                title={lockReason ?? t("domains.removeDomain")}
                aria-label={t("domains.removeHostname", {
                  hostname: domain.hostname,
                })}
              >
                <RiDeleteBinLine className="size-4" aria-hidden="true" />
              </Button>
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>{t("domains.removeConfirm")}</AlertDialogTitle>
                <AlertDialogDescription>
                  {t("domains.removeHint", { hostname: domain.hostname })}
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>{t("common:cancel")}</AlertDialogCancel>
                <AlertDialogAction
                  className="bg-none bg-destructive text-white hover:bg-none hover:bg-destructive/90 active:bg-none"
                  onClick={() => onDelete(domain.id)}
                >
                  {t("domains.remove")}
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </div>
      </div>

      {domain.tlsStatus === "pending" && domain.verifyToken && (
        <div className="rounded-lg bg-panel p-3 text-xs">
          <p className="mb-3 flex items-center gap-1.5 font-medium">
            <RiShieldKeyholeLine
              className="size-3.5 text-warn-600 dark:text-[#fdc700]"
              aria-hidden="true"
            />
            {t("domains.ownershipRequired")}
          </p>
          <div className="grid gap-3 sm:grid-cols-2">
            <TxtRecordField
              label={t("domains.txtName")}
              value={verificationName}
              onCopy={() => copyTxtValue(verificationName, t("domains.txtName"))}
            />
            <TxtRecordField
              label={t("domains.txtValue")}
              value={domain.verifyToken}
              onCopy={() =>
                copyTxtValue(domain.verifyToken ?? "", t("domains.txtValue"))
              }
            />
          </div>
        </div>
      )}

      {domain.verifyError && unverified && (
        <p className="text-xs text-destructive">{domain.verifyError}</p>
      )}
    </div>
  )
}

function TxtRecordField({
  label,
  value,
  onCopy,
}: {
  label: string
  value: string
  onCopy: () => void
}): React.JSX.Element {
  const { t } = useTranslation("apps")
  return (
    <div className="min-w-0">
      <p className="mb-1 text-muted-foreground">{label}</p>
      <div className="flex items-start justify-between gap-2 rounded-md bg-panel-inset py-1 pr-1 pl-2.5">
        <code className="min-w-0 py-1 font-mono leading-5 break-all">
          {value}
        </code>
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          onClick={() => void onCopy()}
          title={t("domains.copyLabel", { label })}
          aria-label={t("domains.copyLabel", { label })}
        >
          <RiFileCopyLine className="size-3.5" aria-hidden="true" />
        </Button>
      </div>
    </div>
  )
}
