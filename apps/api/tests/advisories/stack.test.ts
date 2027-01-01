// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "bun:test"
import { cvss3BaseScore, severityFromDetail } from "../../src/advisories/severity"
import {
  directCrates,
  directNpmDependencies,
  fixedVersion,
  isNewer,
  withLatestVersions,
} from "../../src/advisories/stack"

describe("severityFromDetail", () => {
  it("computes the CVSS v3 base score instead of reading its version", () => {
    expect(cvss3BaseScore("CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H")).toBe(
      9.8
    )
    expect(cvss3BaseScore("CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:C/C:L/I:L/A:N")).toBe(
      6.1
    )
    expect(
      severityFromDetail({
        id: "RUSTSEC-1",
        severity: [
          {
            type: "CVSS_V3",
            score: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H",
          },
        ],
      }).level
    ).toBe("CRITICAL")
  })

  it("prefers the published level and never guesses from a v4 vector", () => {
    const severity = [{ type: "CVSS_V4", score: "CVSS:4.0/AV:N/AC:L" }]
    expect(
      severityFromDetail({
        id: "GHSA-1",
        severity,
        database_specific: { severity: "MODERATE" },
      }).level
    ).toBe("MEDIUM")
    expect(severityFromDetail({ id: "X-1", severity }).level).toBe("UNKNOWN")
  })
})

describe("platform stack", () => {
  it("lists direct production npm dependencies at their locked version", () => {
    const lock = `{
      "workspaces": {
        "apps/api": {
          "name": "@ploydok/api",
          "dependencies": { "hono": "^4.0.0", "zod": "^4.0.0", "@ploydok/db": "workspace:*", },
          "devDependencies": { "vitest": "^3.0.0", },
        },
      },
      "packages": {
        "hono": ["hono@4.13.3", "", {}],
        "zod": ["zod@3.25.76", "", {}],
        "@ploydok/api/zod": ["zod@4.6.7", "", {}],
        "@ploydok/db": ["@ploydok/db@workspace:packages/db"],
        "vitest": ["vitest@3.0.0", "", {}],
      },
    }`
    expect(directNpmDependencies(lock)).toEqual([
      { ecosystem: "npm", name: "hono", current: "4.13.3" },
      { ecosystem: "npm", name: "zod", current: "4.6.7" },
    ])
  })

  it("lists only the crates declared by workspace members", () => {
    const lock = `[[package]]
name = "ploydok-agent"
version = "0.1.0"
dependencies = [
 "ploydok-proto",
 "rand 0.8.8",
]

[[package]]
name = "ploydok-proto"
version = "0.1.0"

[[package]]
name = "rand"
version = "0.7.0"
source = "registry"

[[package]]
name = "rand"
version = "0.8.8"
source = "registry"
dependencies = [
 "libc",
]
`
    expect(directCrates(lock)).toEqual([
      { ecosystem: "crates.io", name: "rand", current: "0.8.8" },
    ])
  })

  it("compares two-part versions and ignores development builds", () => {
    expect(isNewer("16.16", "16.9")).toBe(true)
    expect(isNewer("16.15", "16.15")).toBe(false)
    expect(isNewer("0.1.2", "dev")).toBe(false)
    expect(isNewer(null, "1.0.0")).toBe(false)
  })

  it("keeps the other components when one registry fails", async () => {
    const result = await withLatestVersions(
      [
        { ecosystem: "npm", name: "hono", current: "4.0.0" },
        { ecosystem: "engine", name: "PostgreSQL", current: "16.15" },
        { ecosystem: "crates.io", name: "serde", current: "1.0.0" },
      ],
      async (url) => {
        if (url.includes("npmjs")) return new Response("", { status: 503 })
        if (url.endsWith("/postgresql/16.json"))
          return Response.json({ latest: "16.16", eol: "2028-11-09" })
        return new Response(
          '{"vers":"1.0.9","yanked":false}\n{"vers":"1.0.10","yanked":false}\n{"vers":"1.0.11","yanked":true}\n{"vers":"2.0.0-rc.1","yanked":false}\n'
        )
      }
    )
    expect(
      result.map((item) => [item.latest, item.updateAvailable, item.eol])
    ).toEqual([
      [null, false, null],
      ["16.16", true, "2028-11-09"],
      ["1.0.10", true, null],
    ])
  })

  it("returns the lowest fix above the installed version", () => {
    const advisory = {
      affected: [
        {
          package: { name: "hono" },
          ranges: [
            { type: "SEMVER", events: [{ fixed: "3.9.0" }] },
            { type: "SEMVER", events: [{ fixed: "5.0.1" }] },
            { type: "SEMVER", events: [{ fixed: "4.13.4" }] },
          ],
        },
        {
          package: { name: "other" },
          ranges: [{ type: "SEMVER", events: [{ fixed: "4.13.5" }] }],
        },
      ],
    }
    expect(fixedVersion(advisory, "hono", "4.13.3")).toBe("4.13.4")
    expect(fixedVersion(advisory, "absent", "1.0.0")).toBeNull()
  })
})
