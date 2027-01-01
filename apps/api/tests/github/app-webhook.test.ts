// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "bun:test"
import { groupDeliveries } from "../../src/github/app-webhook"

const delivery = {
  id: "1",
  guid: "g1",
  delivered_at: "2026-12-30T08:00:00Z",
  status: "OK",
  status_code: 200,
  event: "push",
  repository_id: 42,
}

describe("groupDeliveries", () => {
  it("counts a redelivered event as delivered, once", () => {
    expect(
      groupDeliveries(
        [
          {
            ...delivery,
            id: "2",
            delivered_at: "2026-12-30T09:00:00Z",
          },
          { ...delivery, status: "timed out", status_code: 0 },
        ],
        42
      )
    ).toMatchObject([{ id: "2", delivered: true }])
  })

  it("reports a failure and hides other repositories and events", () => {
    expect(
      groupDeliveries(
        [
          { ...delivery, status: "timed out", status_code: 0 },
          { ...delivery, id: "3", guid: "g3", repository_id: 99 },
          { ...delivery, id: "4", guid: "g4", event: "check_run" },
        ],
        42
      )
    ).toMatchObject([
      { id: "1", delivered: false, statusCode: null, status: "timed out" },
    ])
  })
})
