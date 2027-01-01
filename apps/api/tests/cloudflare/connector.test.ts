// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, test } from "bun:test"
import { randomBytes } from "node:crypto"
import { CLOUDFLARED_VERSION } from "@ploydok/shared"
import { connectorCompose, secureConnectorCompose } from "../../src/cloudflare/connector"
import { changeIngress, connectionCounts, TunnelClient } from "../../src/cloudflare/tunnel-client"
import { CloudflareClient } from "../../src/cloudflare/client"
import { cloudflareFixture } from "../helpers/cloudflare"
import {
  resolveServiceCompose,
  maskServiceSecrets,
} from "../../src/services/service-secrets"
import { planComposeSwarmDeploy } from "../../src/worker/compose-swarm"
import { prepareTemplateInstall } from "../../src/marketplace/template-toml"
import { blockedComposeFeature } from "../../src/routes/marketplace"

describe("Native connector", () => {
  test("materializes an encrypted, private, pinned Swarm service with a real entrypoint", async () => {
    const prepared = prepareTemplateInstall({
      compose: connectorCompose,
      projectSlug: "qa",
    })
    expect(prepared.runtimeMode).toBe("swarm")
    const token = randomBytes(32).toString("base64")
    const protectedFields = await secureConnectorCompose(
      prepared.composeResolved,
      token
    )
    expect(JSON.stringify(protectedFields).includes(token)).toBeFalse()
    expect(
      JSON.stringify(maskServiceSecrets(protectedFields)).includes(token)
    ).toBeFalse()
    const stack = planComposeSwarmDeploy({
      compose: await resolveServiceCompose(protectedFields),
      network: "ploydok-proj-demo",
      kindToken: "svc-demo",
      labels: {},
    })
    expect(stack.entrypoint).toBeNull()
    const service = stack.services[0]!
    expect(service.image).toBe("cloudflare/cloudflared:" + CLOUDFLARED_VERSION)
    expect(service.command).toEqual([
      "tunnel",
      "--no-autoupdate",
      "run",
    ])
    expect(service.networks).toEqual(["ploydok-proj-demo"])
    expect(service.env.TUNNEL_TOKEN === token).toBeTrue()
    expect(service.mounts).toHaveLength(0)
    expect(service.runtimePort).toBe(0)
  })

  test("classifies both incompatible features without passing them through", () => {
    expect(
      blockedComposeFeature("services: {proxy: {network_mode: host}}")
    ).toBe("hostNetwork")
    expect(
      blockedComposeFeature(
        "services: {router: {volumes: ['/var/run/docker.sock:/var/run/docker.sock:ro']}}"
      )
    ).toBe("dockerSocket")
    expect(blockedComposeFeature(connectorCompose)).toBeUndefined()
  })

  test("counts connector replicas separately from live connections", () => {
    const result = connectionCounts({
      id: "x",
      name: "test",
      status: "healthy",
      connections: [
        { client_id: "one" },
        { client_id: "one" },
        { client_id: "two" },
        { client_id: "removed", is_pending_reconnect: true },
      ],
    })
    expect(result).toEqual({ replicas: 2, connections: 3 })
  })

  test("keeps the final fallback and external rules and refuses to replace an unknown route", () => {
    const external = {
      hostname: "www.example.test",
      service: "http://origin:8080",
    }
    const fallback = { service: "http_status:404" }
    const config = {
      ingress: [external, fallback],
      warpRouting: { enabled: true },
    }
    const managed = {
      hostname: "api.example.test",
      service: "https://gateway",
      originRequest: { httpHostHeader: "api.example.test" },
    }
    const result = changeIngress(config, managed.hostname, false, managed)
    expect(result.ingress).toEqual([managed, external, fallback])
    expect(
      changeIngress(result, managed.hostname, true, null)
    ).toEqual(config)
    expect(() =>
      changeIngress(config, external.hostname, false, managed)
    ).toThrow("CF_ROUTE_CONFLICT")
    expect(() =>
      changeIngress({ ingress: [] }, managed.hostname, false, managed)
    ).toThrow("CF_TUNNEL_CONFIG")
  })

  test("resolves Access for an exact application only", async () => {
    const cf = cloudflareFixture()
    const remote = new TunnelClient(
      new CloudflareClient("fake", cf.fetchFn),
      cf.accountId
    )
    await expect(remote.accessFor("other.example.test")).rejects.toThrow(
      "CF_ACCESS_REQUIRED"
    )
    expect(await remote.accessFor("private.example.test")).toMatchObject({
      required: true,
      teamName: "example",
      audTag: ["test-audience"],
    })
  })
})
