// SPDX-License-Identifier: AGPL-3.0-only
import { beforeEach, describe, expect, it, mock } from "bun:test"

const compose = (tag: string) =>
  `services:\n  app:\n    image: demo/app:${tag}\n    volumes:\n      - data:/data\nvolumes:\n  data: {}\n`

let row: Record<string, unknown>
const start = mock(async () => {
  row = { ...row, status: "running", swarm_service_names: ["app"] }
})

mock.module("@ploydok/db", () => ({ services: {} }))
mock.module("@ploydok/db/queries", () => ({
  getServiceForUser: mock(async () => row),
}))
mock.module("../../src/logger", () => ({
  childLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
}))
mock.module("../../src/cloudflare/connector", () => ({
  CONNECTOR_TEMPLATE: "cloudflared",
  connectorCompose: "",
}))
mock.module("../../src/marketplace/catalog", () => ({
  isSafeTemplateId: () => true,
  UpstreamUnavailableError: class extends Error {},
  getCatalog: async () => ({ templates: [{ id: "demo", version: "2.0" }] }),
  getTemplateFiles: async () => ({
    dockerCompose: compose("2.0"),
    templateToml: "",
  }),
}))
mock.module("../../src/services/service-secrets", () => ({
  resolveServiceCompose: async (s: { compose_raw: string }) => s.compose_raw,
}))
mock.module("../../src/services/marketplace-orchestrator", () => ({
  planServiceStack: () => ({ services: [{ name: "app" }], entrypoint: null }),
  serviceRuntimeMode: () => "swarm",
  startService: start,
}))

import { updateServiceImages, withServiceLock } from "../../src/services/service-update"

const events: Array<string> = []
let leaving = 0
function deps(pull: () => AsyncGenerator = async function* () {}) {
  return {
    pollMs: 1,
    agent: {
      imagePull: pull,
      listContainers: async (req: { kindFilter: string }) => {
        events.push(`list:${req.kindFilter}`)
        return { containers: leaving-- > 0 ? [{ serviceId: "svc-1" }] : [] }
      },
    },
    swarm: {
      serviceRemove: async () => {
        events.push("remove")
      },
    },
    db: {
      update: () => ({
        set: (values: Record<string, unknown>) => ({
          where: async () => {
            row = { ...row, ...values }
          },
        }),
      }),
    },
  } as never
}

beforeEach(() => {
  events.length = 0
  leaving = 0
  start.mockClear()
  row = {
    id: "svc-1",
    slug: "demo",
    status: "running",
    template_id: "demo",
    template_version: "1.0",
    compose_raw: compose("1.0"),
    swarm_service_names: ["app"],
  }
})

describe("updateServiceImages", () => {
  it("restarts the service on the template image", async () => {
    await updateServiceImages(deps(), "user-1", "svc-1")
    expect(row).toMatchObject({ status: "running", template_version: "2.0" })
    expect(row["compose_raw"]).toContain("demo/app:2.0")
  })

  it("waits for the old containers before starting the new ones", async () => {
    leaving = 2
    start.mockImplementationOnce(async () => {
      events.push("start")
    })
    await updateServiceImages(deps(), "user-1", "svc-1")
    expect(events).toEqual([
      "remove",
      "list:service",
      "list:service",
      "list:service",
      "start",
    ])
  })

  it("leaves the service untouched when the image cannot be pulled", async () => {
    const pull = async function* (): AsyncGenerator {
      yield {}
      throw new Error("manifest unknown")
    }
    await expect(
      updateServiceImages(deps(pull), "user-1", "svc-1")
    ).rejects.toThrow("manifest unknown")
    expect(events).toEqual([])
    expect(row).toMatchObject({ status: "running", template_version: "1.0" })
  })

  it("restores the previous version when the new one does not start", async () => {
    start.mockImplementationOnce(async () => {
      throw new Error("crash loop")
    })
    await expect(
      updateServiceImages(deps(), "user-1", "svc-1")
    ).rejects.toMatchObject({ code: "UPDATE_ROLLED_BACK" })
    expect(start).toHaveBeenCalledTimes(2)
    expect(row).toMatchObject({
      status: "running",
      template_version: "1.0",
      compose_raw: compose("1.0"),
    })
  })

  it("does not start a service that was stopped", async () => {
    row["status"] = "stopped"
    await updateServiceImages(deps(), "user-1", "svc-1")
    expect(start).not.toHaveBeenCalled()
    expect(row).toMatchObject({ status: "stopped", template_version: "2.0" })
  })

  it("refuses a second operation on the same service", async () => {
    await withServiceLock("svc-1", async () => {
      await expect(
        updateServiceImages(deps(), "user-1", "svc-1")
      ).rejects.toMatchObject({ code: "CONFLICT" })
    })
  })
})
