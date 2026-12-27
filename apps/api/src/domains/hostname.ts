// SPDX-License-Identifier: AGPL-3.0-only
export function domainCollisionCandidates(hostname: string): string[] {
  if (hostname.startsWith("*.")) return [hostname]
  const candidates = new Set([hostname])
  const labels = hostname.split(".")
  if (labels.length > 2) {
    candidates.add(`*.${labels.slice(1).join(".")}`)
  }
  return [...candidates]
}
