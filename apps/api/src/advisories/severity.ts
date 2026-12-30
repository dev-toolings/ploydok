// SPDX-License-Identifier: AGPL-3.0-only
import type { OsvVulnerabilityDetail } from "@ploydok/app-auditor"

export interface SeverityInfo {
  level: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL" | "UNKNOWN"
  type: string | null
  score: string | null
}

const PUBLISHED_LEVELS: Record<string, SeverityInfo["level"]> = {
  LOW: "LOW",
  MODERATE: "MEDIUM",
  MEDIUM: "MEDIUM",
  HIGH: "HIGH",
  CRITICAL: "CRITICAL",
}

/**
 * Level published by the advisory database, else computed from its CVSS v3
 * vector. A CVSS v4 vector without a published level stays UNKNOWN.
 */
export function severityFromDetail(
  detail: OsvVulnerabilityDetail
): SeverityInfo {
  const vectors = detail.severity ?? []
  const v3 = vectors.find((item) => item.score.startsWith("CVSS:3"))
  const shown = v3 ?? vectors[0]
  const source = { type: shown?.type ?? null, score: shown?.score ?? null }
  const published =
    PUBLISHED_LEVELS[
      String(detail.database_specific?.["severity"] ?? "").toUpperCase()
    ]
  if (published) return { level: published, ...source }
  const score = v3 ? cvss3BaseScore(v3.score) : null
  return { level: score === null ? "UNKNOWN" : levelFor(score), ...source }
}

function levelFor(score: number): SeverityInfo["level"] {
  if (score >= 9) return "CRITICAL"
  if (score >= 7) return "HIGH"
  if (score >= 4) return "MEDIUM"
  return score > 0 ? "LOW" : "UNKNOWN"
}

const IMPACT = { H: 0.56, L: 0.22, N: 0 }
const WEIGHTS: Record<string, Record<string, number>> = {
  AV: { N: 0.85, A: 0.62, L: 0.55, P: 0.2 },
  AC: { L: 0.77, H: 0.44 },
  UI: { N: 0.85, R: 0.62 },
  C: IMPACT,
  I: IMPACT,
  A: IMPACT,
}

/** Base score of the CVSS v3.x specification, null for an invalid vector. */
export function cvss3BaseScore(vector: string): number | null {
  const metrics = new Map(
    vector.split("/").map((part) => part.split(":") as [string, string])
  )
  const weight = (key: string) => WEIGHTS[key]?.[metrics.get(key) ?? ""] ?? NaN
  const changed = metrics.get("S") === "C"
  const privileges =
    { N: 0.85, L: changed ? 0.68 : 0.62, H: changed ? 0.5 : 0.27 }[
      metrics.get("PR") ?? ""
    ] ?? NaN
  const base = 1 - (1 - weight("C")) * (1 - weight("I")) * (1 - weight("A"))
  const impact = changed
    ? 7.52 * (base - 0.029) - 3.25 * (base - 0.02) ** 15
    : 6.42 * base
  const exploitability =
    8.22 * weight("AV") * weight("AC") * privileges * weight("UI")
  if (Number.isNaN(impact + exploitability)) return null
  if (impact <= 0) return 0
  const total = (impact + exploitability) * (changed ? 1.08 : 1)
  // Rounded up to one decimal, as the specification requires.
  return Math.ceil(Math.round(Math.min(total, 10) * 100_000) / 10_000) / 10
}
