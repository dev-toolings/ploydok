// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "bun:test"
import { isDockerCleanupScheduleEnabled, last2350Utc } from "../../../src/worker/jobs/docker-cleanup"

describe("Docker cleanup schedule", () => {
  it("finds the last 23:50 UTC", () => {
    const last = (at: string) => last2350Utc(new Date(at)).toISOString()
    expect(last("2026-09-01T23:49:59.999Z")).toBe("2026-08-31T23:50:00.000Z")
    expect(last("2026-09-01T23:50:00.000Z")).toBe("2026-09-01T23:50:00.000Z")
  })

  it("is explicitly disabled unless the operator enables it", () => {
    expect(isDockerCleanupScheduleEnabled(false)).toBe(false)
    expect(isDockerCleanupScheduleEnabled(true)).toBe(true)
  })
})
