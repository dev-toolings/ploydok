// SPDX-License-Identifier: AGPL-3.0-only
import { isIP } from "node:net"
import { cloudflareZoneForHostname, isPrivateSslipDomain } from "@ploydok/shared"
import type { Db } from "@ploydok/db"
import { expectedDnsRecords } from "../domains/routing"
import { env } from "../env"
import { childLogger } from "../logger"
import { isBlockedIpAddress } from "../routes/event-webhooks"
import {
  CloudflareError,
  cloudflareFailure,
  DOMAIN_RECORD_MARK,
  type CloudflareClient,
  type CloudflareFetch,
} from "./client"
import { workspaceClient } from "./connection"

const log = childLogger("cloudflare")

/**
 * "created": Ploydok added the missing records. "exists": they were already
 * right. "conflict": the name already leads elsewhere, so nothing was changed.
 * "skipped": Cloudflare does not manage this name here. "failed": try again.
 */
export type DomainDnsResult =
  | "created"
  | "exists"
  | "conflict"
  | "skipped"
  | "failed"

export interface DomainRow {
  id: string
  hostname: string
  verify_token: string | null
}
interface Options {
  fetchFn?: CloudflareFetch | undefined
  publicHost?: string
}

const mark = (domain: Pick<DomainRow, "id">) => DOMAIN_RECORD_MARK + domain.id
const verifyName = (hostname: string) =>
  "_ploydok-verify." + hostname.replace(/^\*\./, "")

/** A public record that leads to a private address would never work. */
function isPublicTarget(host: string): boolean {
  if (isIP(host)) return !isBlockedIpAddress(host)
  return (
    host.includes(".") &&
    !/\.(localhost|local|internal|lan|test)$/i.test(host) &&
    !isPrivateSslipDomain(host, host)
  )
}

/** Whether visitors can reach this server without a tunnel. */
export function hasPublicAddress(publicHost = env.PLOYDOK_PUBLIC_HOST) {
  const [target] = expectedDnsRecords("", publicHost)
  return !!target && isPublicTarget(target.value)
}

async function zoneFor(client: CloudflareClient, hostname: string) {
  const zones = await client.listZones()
  return cloudflareZoneForHostname(
    zones.filter((zone) => zone.status === "active"),
    hostname.replace(/^\*\./, "")
  )
}

/**
 * Point a custom domain at this server and prove its ownership, when its zone
 * is in the workspace's Cloudflare account. The record is not proxied, so the
 * certificate works like on any other DNS host. Never edits a record that was
 * already there.
 */
export async function createDomainRecords(
  db: Db,
  orgId: string,
  domain: DomainRow,
  options: Options = {}
): Promise<DomainDnsResult> {
  const [target] = expectedDnsRecords(
    domain.hostname,
    options.publicHost ?? env.PLOYDOK_PUBLIC_HOST
  )
  if (!target || !isPublicTarget(target.value)) return "skipped"
  try {
    const { client } = await workspaceClient(db, orgId, options.fetchFn)
    const zone = await zoneFor(client, domain.hostname)
    if (!zone) return "skipped"
    const [current, proofs] = await Promise.all([
      client.listRecords(zone.id, domain.hostname),
      client.listRecords(zone.id, verifyName(domain.hostname)),
    ])
    const addresses = current.filter((r) =>
      ["A", "AAAA", "CNAME"].includes(r.type)
    )
    const right = addresses.some(
      (r) =>
        r.type === target.type &&
        r.content.toLowerCase() === target.value.toLowerCase()
    )
    // A CNAME cannot share its name with any other record.
    if (!right && (addresses.length || (target.type === "CNAME" && current.length)))
      return "conflict"
    const proven =
      !domain.verify_token ||
      proofs.some((r) => r.content.replaceAll('"', "") === domain.verify_token)
    if (!proven)
      await client.writeRecord(zone.id, {
        type: "TXT",
        name: verifyName(domain.hostname),
        content: domain.verify_token!,
        ttl: 1,
        proxied: false,
        comment: mark(domain),
      })
    if (!right)
      await client.writeRecord(zone.id, {
        type: target.type,
        name: domain.hostname,
        content: target.value,
        ttl: 1,
        proxied: false,
        comment: mark(domain),
      })
    return proven && right ? "exists" : "created"
  } catch (error) {
    if (error instanceof CloudflareError && error.code === "CF_CONNECT_FIRST")
      return "skipped"
    log.warn(
      { reason: cloudflareFailure(error), domainId: domain.id },
      "domain records could not be created"
    )
    return "failed"
  }
}

/** Remove the records Ploydok created for this domain, and only those. */
export async function removeDomainRecords(
  client: CloudflareClient,
  domain: Pick<DomainRow, "id" | "hostname">
): Promise<void> {
  const zone = await zoneFor(client, domain.hostname)
  if (!zone) return
  for (const name of [domain.hostname, verifyName(domain.hostname)])
    for (const record of await client.listRecords(zone.id, name))
      if (record.comment === mark(domain))
        await client.deleteRecord(zone.id, record.id)
}
