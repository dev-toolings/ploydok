// SPDX-License-Identifier: AGPL-3.0-only
import { lookup } from "node:dns/promises"
import { isIP, type LookupFunction } from "node:net"

export class SsrfError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "SsrfError"
  }
}

export type ResolvedAddress = {
  address: string
  family: number
}

export type SafeOutboundTarget = {
  url: URL
  hostname: string
  addresses: ResolvedAddress[]
  pinnedAddress: string
  family: number
}

type SafeFetchInit = RequestInit & {
  tls?: { serverName?: string; rejectUnauthorized?: boolean }
}

export function normalizeHostname(hostname: string): string {
  const trimmed = hostname.trim().toLowerCase().replace(/\.$/, "")
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

function parseIpv4(hostname: string): [number, number, number, number] | null {
  if (isIP(hostname) !== 4) return null
  const parts = hostname.split(".").map((part) => Number(part))
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part))) {
    return null
  }
  return parts as [number, number, number, number]
}

function isBlockedIpv4(hostname: string): boolean {
  const parts = parseIpv4(hostname)
  if (!parts) return false
  const [a, b] = parts
  if (a === 0) return true
  if (a === 10) return true
  if (a === 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a >= 224 && a <= 239) return true
  return false
}

function parseHextet(part: string): number | null {
  if (!/^[0-9a-f]{1,4}$/i.test(part)) return null
  return Number.parseInt(part, 16)
}

function expandIpv6(hostname: string): number[] | null {
  if (isIP(hostname) !== 6) return null
  let value = hostname.toLowerCase()
  const zone = value.indexOf("%")
  if (zone !== -1) value = value.slice(0, zone)

  let ipv4Tail: number[] | null = null
  const lastColon = value.lastIndexOf(":")
  const maybeIpv4 = value.slice(lastColon + 1)
  if (maybeIpv4.includes(".")) {
    const parsed = parseIpv4(maybeIpv4)
    if (!parsed) return null
    ipv4Tail = parsed
    value = `${value.slice(0, lastColon)}:${(
      (parsed[0] << 8) |
      parsed[1]
    ).toString(16)}:${((parsed[2] << 8) | parsed[3]).toString(16)}`
  }

  const halves = value.split("::")
  if (halves.length > 2) return null
  const head = halves[0] ? halves[0].split(":") : []
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : []
  if (head.some((part) => part === "") || tail.some((part) => part === "")) {
    return null
  }
  const missing = 8 - head.length - tail.length
  if (halves.length === 1) {
    if (head.length !== 8) return null
  } else if (missing < 0) {
    return null
  }

  const hextets = [
    ...head,
    ...Array(halves.length === 2 ? missing : 0).fill("0"),
    ...tail,
  ]
  if (hextets.length !== 8) return null
  const bytes: number[] = []
  for (const part of hextets) {
    const n = parseHextet(part)
    if (n === null) return null
    bytes.push((n >> 8) & 0xff, n & 0xff)
  }
  if (ipv4Tail && bytes.length === 16) {
    bytes[12] = ipv4Tail[0]!
    bytes[13] = ipv4Tail[1]!
    bytes[14] = ipv4Tail[2]!
    bytes[15] = ipv4Tail[3]!
  }
  return bytes
}

function ipv4FromMapped(bytes: number[]): string | null {
  const prefixZero = bytes.slice(0, 10).every((byte) => byte === 0)
  if (prefixZero && bytes[10] === 0xff && bytes[11] === 0xff) {
    return `${bytes[12]!}.${bytes[13]!}.${bytes[14]!}.${bytes[15]!}`
  }
  const compatible =
    bytes.slice(0, 12).every((byte) => byte === 0) &&
    !(
      bytes[12] === 0 &&
      bytes[13] === 0 &&
      bytes[14] === 0 &&
      (bytes[15] ?? 0) <= 1
    )
  if (compatible) {
    return `${bytes[12]!}.${bytes[13]!}.${bytes[14]!}.${bytes[15]!}`
  }
  return null
}

function isBlockedIpv6(hostname: string): boolean {
  const bytes = expandIpv6(hostname)
  if (!bytes) return false

  const mapped = ipv4FromMapped(bytes)
  if (mapped) return isBlockedIpv4(mapped)

  const first = bytes[0]!
  const second = bytes[1]!
  if (bytes.every((byte) => byte === 0)) return true
  if (bytes.slice(0, 15).every((byte) => byte === 0) && bytes[15] === 1) {
    return true
  }
  if ((first & 0xfe) === 0xfc) return true
  if (first === 0xfe && (second & 0xc0) === 0x80) return true
  if (first === 0xff) return true
  return false
}

export function isBlockedIpAddress(hostname: string): boolean {
  const host = normalizeHostname(hostname)
  const version = isIP(host)
  if (version === 4) return isBlockedIpv4(host)
  if (version === 6) return isBlockedIpv6(host)
  return false
}

export function isBlockedHostname(hostname: string): boolean {
  const host = normalizeHostname(hostname)
  return host === "localhost" || host.endsWith(".localhost")
}

async function resolveHostname(hostname: string): Promise<ResolvedAddress[]> {
  const host = normalizeHostname(hostname)
  if (isBlockedHostname(host) || isBlockedIpAddress(host)) {
    throw new SsrfError("URL points to a blocked private address")
  }

  if (isIP(host) !== 0) {
    return [{ address: host, family: isIP(host) }]
  }

  let addresses: ResolvedAddress[]
  try {
    addresses = await lookup(host, { all: true, verbatim: true })
  } catch {
    throw new SsrfError("URL host could not be resolved safely")
  }

  if (
    addresses.length === 0 ||
    addresses.some((address) => isBlockedIpAddress(address.address))
  ) {
    throw new SsrfError("URL resolves to a blocked private address")
  }
  return addresses
}

export async function resolveSafeOutboundUrl(
  rawUrl: string | URL
): Promise<SafeOutboundTarget> {
  let parsed: URL
  try {
    parsed = rawUrl instanceof URL ? rawUrl : new URL(rawUrl)
  } catch {
    throw new SsrfError("URL is invalid")
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new SsrfError("URL must use http or https")
  }
  if (parsed.username || parsed.password) {
    throw new SsrfError("URL must not include credentials")
  }

  const hostname = normalizeHostname(parsed.hostname)
  const addresses = await resolveHostname(hostname)
  const pinned = addresses[0]!
  return {
    url: parsed,
    hostname,
    addresses,
    pinnedAddress: pinned.address,
    family: pinned.family,
  }
}

export function pinUrlToAddress(url: URL, address: string): URL {
  const pinned = new URL(url)
  pinned.hostname = address.includes(":") ? `[${address}]` : address
  return pinned
}

export async function fetchSafeOutbound(
  input: string | URL,
  init: SafeFetchInit = {}
): Promise<Response> {
  const target = await resolveSafeOutboundUrl(input)
  const pinned = pinUrlToAddress(target.url, target.pinnedAddress)
  const headers = new Headers(init.headers)
  if (!headers.has("Host")) headers.set("Host", target.url.host)

  const tls =
    target.url.protocol === "https:" && isIP(target.hostname) === 0
      ? { serverName: target.hostname, rejectUnauthorized: true }
      : init.tls

  return fetch(pinned.toString(), {
    ...init,
    headers,
    redirect: init.redirect ?? "error",
    ...(tls ? { tls } : {}),
  })
}

export function createSafeLookup(): LookupFunction {
  return (hostname, options, callback) => {
    const returnAll = options.all === true
    const fail = (error: NodeJS.ErrnoException) => {
      if (returnAll) callback(error, [])
      else callback(error, "", 0)
    }

    void resolveHostname(hostname).then(
      (addresses) => {
        const family =
          options.family === "IPv4"
            ? 4
            : options.family === "IPv6"
              ? 6
              : options.family
        const matching =
          family === 4 || family === 6
            ? addresses.filter((address) => address.family === family)
            : addresses
        if (matching.length === 0) {
          const notFound = new Error(
            `host could not be resolved: ${hostname}`
          ) as NodeJS.ErrnoException
          notFound.code = "ENOTFOUND"
          fail(notFound)
          return
        }
        if (returnAll) {
          callback(null, matching)
        } else {
          const address = matching[0]!
          callback(null, address.address, address.family)
        }
      },
      (error: unknown) => {
        const wrapped = (
          error instanceof Error ? error : new Error(String(error))
        ) as NodeJS.ErrnoException
        wrapped.code = wrapped.code ?? "ESSRF"
        fail(wrapped)
      }
    )
  }
}
