// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { useTranslation } from "react-i18next"
import { cloudflareZoneForHostname } from "@ploydok/shared"
import { Input } from "@workspace/ui/components/input"
import { Label } from "@workspace/ui/components/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@workspace/ui/components/select"
import { useZones } from "../../lib/cloudflare"
import { Problem } from "../cloudflare/Controls"

/** `zone` is empty until one is chosen. An empty subdomain means the zone. */
export interface TunnelAddress {
  subdomain: string
  zone: string
}

export function tunnelHostname({ subdomain, zone }: TunnelAddress): string {
  const prefix = subdomain.trim().toLowerCase()
  return zone && prefix ? `${prefix}.${zone}` : zone
}

/** A domain of the connected Cloudflare account, then an optional subdomain. */
export function TunnelAddressFields({
  org,
  value,
  onChange,
  missingZone,
  disabled,
}: {
  org: string
  value: TunnelAddress
  onChange: (value: TunnelAddress) => void
  /** The form was sent without a domain. */
  missingZone: boolean
  disabled?: boolean
}): React.JSX.Element {
  const { t } = useTranslation(["apps", "common"])
  const id = React.useId()
  const query = useZones(org, true)
  const zones = (query.data ?? []).filter((zone) => zone.status === "active")
  const hostname = tunnelHostname(value)
  if (query.error)
    return (
      <Problem
        error={query.error}
        retry={() => void query.refetch()}
        busy={query.isFetching}
      />
    )
  return (
    <div className="space-y-4">
      <div className="space-y-1.5">
        <Label htmlFor={id + "-zone"}>
          {t("domains.tunnel.domain")}
          <span aria-hidden="true" className="text-destructive">
            *
          </span>
        </Label>
        <Select
          value={value.zone}
          disabled={disabled || !zones.length}
          onValueChange={(zone) => onChange({ ...value, zone })}
        >
          <SelectTrigger
            id={id + "-zone"}
            className="w-full"
            aria-busy={query.isLoading}
            aria-required="true"
            aria-invalid={missingZone}
            aria-describedby={missingZone ? id + "-missing" : undefined}
          >
            <SelectValue
              placeholder={t(
                query.isLoading
                  ? "domains.tunnel.loadingDomains"
                  : zones.length
                    ? "domains.tunnel.chooseDomain"
                    : "domains.tunnel.noDomain"
              )}
            />
          </SelectTrigger>
          <SelectContent>
            {zones.map((zone) => (
              <SelectItem key={zone.id} value={zone.name}>
                {zone.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {missingZone && (
          <p
            id={id + "-missing"}
            role="alert"
            className="text-[13px] leading-5 text-destructive"
          >
            {t("domains.tunnel.domainRequired")}
          </p>
        )}
      </div>
      <div className="space-y-1.5">
        <Label htmlFor={id + "-sub"}>
          {t("domains.tunnel.subdomain")}
          <span className="font-normal text-muted-foreground">
            ({t("common:optional")})
          </span>
        </Label>
        <Input
          id={id + "-sub"}
          placeholder="app"
          autoCapitalize="none"
          autoComplete="off"
          spellCheck={false}
          disabled={disabled}
          value={value.subdomain}
          aria-describedby={id + "-hint"}
          onChange={(event) => {
            const typed = event.target.value
            // A full address was pasted: split it between the two fields.
            const match = cloudflareZoneForHostname(zones, typed)
            onChange(
              match
                ? {
                    zone: match.name,
                    subdomain: typed.trim().slice(0, -match.name.length - 1),
                  }
                : { ...value, subdomain: typed }
            )
          }}
        />
        <p
          id={id + "-hint"}
          className="text-[13px] leading-5 text-muted-foreground"
        >
          {t("domains.tunnel.subdomainHint")}
        </p>
      </div>
      <div role="status">
        {hostname && (
          <div className="rounded-xl bg-panel p-3">
            <p className="text-sm font-medium break-all">https://{hostname}</p>
            <p className="text-[13px] leading-5 text-muted-foreground">
              {t("domains.tunnel.preview")}
            </p>
          </div>
        )}
      </div>
    </div>
  )
}
