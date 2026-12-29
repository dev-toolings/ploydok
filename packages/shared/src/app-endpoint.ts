// SPDX-License-Identifier: AGPL-3.0-only
// A public ACME issuer cannot validate a generated name pointing at a LAN.
// Match the configured suffix, never a DNS answer or an arbitrary private IP.
export function isPrivateSslipDomain(host: string, base: string): boolean {
  const suffix = base.toLowerCase()
  const name = host.toLowerCase()
  if (name !== suffix && !name.endsWith(`.${suffix}`)) return false
  const match = /^(\d{1,3})-(\d{1,3})-(\d{1,3})-(\d{1,3})\.sslip\.io$/.exec(
    suffix
  )
  if (
    !match ||
    match
      .slice(1)
      .some((part) => Number(part) > 255 || String(Number(part)) !== part)
  ) {
    return false
  }
  const second = Number(match[2])
  return (
    match[1] === "10" ||
    (match[1] === "172" && second >= 16 && second <= 31) ||
    (match[1] === "192" && second === 168)
  )
}

export function appEndpoint(
  host: string,
  config: {
    domainBase: string
    publicScheme: "http" | "https"
    publicPort?: number | null | undefined
  }
) {
  if (
    config.publicScheme === "https" &&
    isPrivateSslipDomain(host, config.domainBase)
  ) {
    return { scheme: "http" as const, port: null }
  }
  return { scheme: config.publicScheme, port: config.publicPort ?? null }
}
