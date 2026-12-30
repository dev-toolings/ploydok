// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { useTranslation } from "react-i18next"
import { Link } from "@tanstack/react-router"
import { RiArrowDownSLine } from "@remixicon/react"
import { Button } from "@workspace/ui/components/button"
import { Checkbox } from "@workspace/ui/components/checkbox"
import { Input } from "@workspace/ui/components/input"
import { Label } from "@workspace/ui/components/label"
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "../i18n/dialog"
import { useCloudflareConnection } from "../../lib/cloudflare"
import { usePublishTunnel } from "../../lib/domains"
import { CertificateValidationField } from "./CertificateValidationField"
import { TunnelAddressFields, tunnelHostname } from "./TunnelAddressFields"
import type { CreateDomainParams, TlsModeInput } from "../../lib/domains"

const DNS_LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
const HOSTNAME_REGEX = new RegExp(`^(?:${DNS_LABEL}\\.)+[a-z]{2,63}$`, "i")
const WILDCARD_HOSTNAME_REGEX = new RegExp(
  `^\\*\\.(?:${DNS_LABEL}\\.)+[a-z]{2,63}$`,
  "i"
)

type Access = "tunnel" | "direct"
const NO_ADDRESS = { subdomain: "", zone: "" }

export interface AddDomainDialogProps {
  org: string
  appId: string
  /** False when this server has no public address. */
  directAccess: boolean
  onAdd: (params: CreateDomainParams) => Promise<unknown>
  isAdding?: boolean
  lockReason?: string
}

function normalizeHostname(rawHostname: string, wildcard: boolean) {
  const lower = rawHostname.trim().toLowerCase()
  return wildcard && !lower.startsWith("*.") ? `*.${lower}` : lower
}

function validateHostname(
  hostname: string,
  tlsMode: TlsModeInput,
  t: (key: string) => string
): string | null {
  if (hostname.length > 253) return t("domains.tooLong")
  if (hostname.startsWith("*.")) {
    if (tlsMode === "http01") {
      return t("domains.wildcardRequiresDns")
    }
    return WILDCARD_HOSTNAME_REGEX.test(hostname)
      ? null
      : t("domains.invalidWildcard")
  }
  return HOSTNAME_REGEX.test(hostname) ? null : t("domains.invalidHostname")
}

export function AddDomainDialog({
  org,
  appId,
  directAccess,
  onAdd,
  isAdding,
  lockReason,
}: AddDomainDialogProps): React.JSX.Element {
  const { t } = useTranslation(["apps", "common"])
  const [open, setOpen] = React.useState(false)
  const [hostname, setHostname] = React.useState("")
  const [address, setAddress] = React.useState(NO_ADDRESS)
  const [missingZone, setMissingZone] = React.useState(false)
  const [tlsMode, setTlsMode] = React.useState<TlsModeInput>("auto")
  const [wildcard, setWildcard] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [chosen, setChosen] = React.useState<Access | null>(null)
  const publish = usePublishTunnel(org, appId)
  const connection = useCloudflareConnection(org, open)
  // Only owners may read the connection, and only they may publish through it.
  const canTunnel = !connection.isError
  const connected =
    !!connection.data?.connected &&
    (connection.data.method === "token" ||
      !!connection.data.oauth?.features.includes("tunnels"))
  const access: Access = !canTunnel
    ? "direct"
    : (chosen ?? (directAccess ? "direct" : "tunnel"))
  const tunnel = access === "tunnel"
  const bareHostname = hostname.trim().replace(/^\*\./, "")
  const isWildcard = wildcard || hostname.trim().startsWith("*.")

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (tunnel && !address.zone) {
      setMissingZone(true)
      return
    }
    const normalized = tunnel
      ? tunnelHostname(address)
      : normalizeHostname(hostname, wildcard)
    const validationError =
      tunnel && normalized.startsWith("*.")
        ? t("domains.tunnel.noWildcard")
        : validateHostname(normalized, tlsMode, t)
    if (validationError) {
      setError(validationError)
      return
    }
    setError(null)
    const request = tunnel
      ? publish.mutateAsync({ hostname: normalized })
      : onAdd({
          hostname: normalized,
          tls_mode: tlsMode,
          dns01_provider: tlsMode === "dns01" ? "cloudflare" : undefined,
          wildcard: normalized.startsWith("*."),
        })
    const saved = await request.then(
      () => true,
      () => false
    )
    if (!saved) return
    setOpen(false)
    setHostname("")
    setAddress(NO_ADDRESS)
    setTlsMode("auto")
    setWildcard(false)
    setChosen(null)
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        setMissingZone(false)
      }}
    >
      <DialogTrigger asChild>
        <Button size="sm" disabled={Boolean(lockReason)}>
          {t("domains.addDomain")}
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{t("domains.addCustom")}</DialogTitle>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          {canTunnel && (
            <fieldset
              className="grid gap-2 sm:grid-cols-2"
              disabled={isAdding || publish.isPending}
            >
              <legend className="mb-2 text-sm font-medium">
                {t("domains.tunnel.legend")}
              </legend>
              {(["tunnel", "direct"] as const).map((option) => (
                <label
                  key={option}
                  className="flex cursor-pointer items-start gap-3 rounded-xl border bg-panel-inset p-3 text-sm has-checked:border-primary has-checked:bg-primary/5 has-focus-visible:ring-2 has-focus-visible:ring-ring"
                >
                  <input
                    type="radio"
                    name="domain-access"
                    value={option}
                    checked={access === option}
                    onChange={() => {
                      setChosen(option)
                      setError(null)
                    }}
                    className="mt-0.5 size-4 shrink-0 accent-primary outline-none"
                  />
                  <span>
                    <span className="font-medium">
                      {t(`domains.tunnel.option.${option}`)}
                    </span>
                    <span className="block text-[13px] leading-5 text-muted-foreground">
                      {t(
                        option === "direct" && !directAccess
                          ? "domains.tunnel.noPublicAddress"
                          : `domains.tunnel.optionHint.${option}`
                      )}
                    </span>
                  </span>
                </label>
              ))}
            </fieldset>
          )}

          {tunnel && connection.data && !connected && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-panel p-3">
              <p className="min-w-0 flex-1 basis-48 text-[13px] leading-5 text-muted-foreground">
                {t("domains.tunnel.connectFirst")}
              </p>
              <Button asChild size="sm" variant="outline">
                <Link to="/orgs/$orgSlug/cloudflare" params={{ orgSlug: org }}>
                  {t("domains.tunnel.connect")}
                </Link>
              </Button>
            </div>
          )}

          {tunnel && connected && (
            <TunnelAddressFields
              org={org}
              value={address}
              missingZone={missingZone}
              disabled={publish.isPending}
              onChange={(next) => {
                setAddress(next)
                if (next.zone) setMissingZone(false)
                setError(null)
              }}
            />
          )}

          {!tunnel && (
            <>
              <div className="space-y-1.5">
                <Label htmlFor="hostname">{t("domains.hostname")}</Label>
                <Input
                  id="hostname"
                  placeholder={t("domains.placeholder")}
                  value={hostname}
                  onChange={(e) => {
                    setHostname(e.target.value)
                    setError(null)
                  }}
                />
              </div>

              <label className="flex items-center gap-2 text-sm">
                <Checkbox
                  checked={isWildcard}
                  disabled={tlsMode === "http01"}
                  onCheckedChange={(checked) => {
                    setWildcard(checked === true)
                    if (checked !== true) setHostname(bareHostname)
                    setError(null)
                  }}
                />
                {t("domains.wildcardCert", {
                  hostname: bareHostname || t("domains.exampleCom"),
                })}
              </label>

              <details className="group rounded-lg border border-border">
                <summary className="flex cursor-pointer list-none items-center justify-between gap-2 rounded-lg px-3 py-2 text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring">
                  {t("domains.advancedOptions")}
                  <RiArrowDownSLine
                    className="size-4 text-muted-foreground transition-transform group-open:rotate-180"
                    aria-hidden="true"
                  />
                </summary>
                <div className="px-3 pt-1 pb-3">
                  <CertificateValidationField
                    value={tlsMode}
                    wildcard={isWildcard}
                    onChange={(mode) => {
                      setTlsMode(mode)
                      setError(null)
                    }}
                  />
                </div>
              </details>
            </>
          )}

          {error && (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          )}

          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setOpen(false)}
            >
              {t("common:cancel")}
            </Button>
            <Button
              type="submit"
              size="sm"
              loading={isAdding || publish.isPending}
              disabled={tunnel ? !connected : !hostname.trim()}
            >
              {tunnel
                ? t(
                    publish.isPending
                      ? "domains.tunnel.publishing"
                      : "domains.tunnel.publish"
                  )
                : isAdding
                  ? t("domains.adding")
                  : t("domains.addDomain")}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  )
}
