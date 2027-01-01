// SPDX-License-Identifier: AGPL-3.0-only
import { afterAll, beforeEach, describe, expect, it, spyOn } from "bun:test"
import * as apiModule from "../../lib/api"
import {
  createEventWebhook,
  listEventWebhooks,
  testEventWebhook,
} from "../../lib/event-webhooks"

const apiFetchMock = spyOn(apiModule, "apiFetch")

afterAll(() => {
  apiFetchMock.mockRestore()
})

describe("event webhook client", () => {
  beforeEach(() => {
    apiFetchMock.mockReset()
  })

  it("lists webhooks for the organization slug", async () => {
    apiFetchMock.mockResolvedValue({
      webhooks: [
        {
          id: "wh-1",
          name: "Ops",
          url: "https://hooks.example.test/ploydok",
          events: ["deploy.succeeded"],
          enabled: true,
          last_triggered_at: null,
          last_response_status: null,
          last_error: null,
          created_at: "2027-01-01T00:00:00.000Z",
        },
      ],
    })

    await expect(listEventWebhooks("acme")).resolves.toHaveLength(1)
    expect(apiFetchMock).toHaveBeenCalledWith("/orgs/acme/event-webhooks")
  })

  it("creates a webhook and returns the one-time secret", async () => {
    apiFetchMock.mockResolvedValue({
      id: "wh-2",
      name: "Ops",
      url: "https://hooks.example.test/ploydok",
      events: ["deploy.failed"],
      enabled: true,
      secret: "abc",
    })

    await expect(
      createEventWebhook("acme", {
        name: "Ops",
        url: "https://hooks.example.test/ploydok",
        events: ["deploy.failed"],
      })
    ).resolves.toMatchObject({ id: "wh-2", secret: "abc" })
  })

  it("posts a test delivery", async () => {
    apiFetchMock.mockResolvedValue({ status: 204, latency_ms: 12 })
    await expect(testEventWebhook("acme", "wh-1")).resolves.toEqual({
      status: 204,
      latency_ms: 12,
    })
    expect(apiFetchMock).toHaveBeenCalledWith(
      "/orgs/acme/event-webhooks/wh-1/test",
      { method: "POST" }
    )
  })
})
