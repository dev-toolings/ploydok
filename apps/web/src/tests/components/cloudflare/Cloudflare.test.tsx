// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, describe, expect, it } from "bun:test"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import {
  cleanup,
  fireEvent,
  render,
  waitFor,
  within,
} from "@testing-library/react"
import { AccessForm } from "../../../components/cloudflare/AccessForm"
import { ConnectionSheet } from "../../../components/cloudflare/ConnectionSheet"
import { DnsPanel } from "../../../components/cloudflare/DnsPanel"
import { OAuthClientForm } from "../../../components/cloudflare/OAuthClientForm"
import { invalidateGetCache, resetCsrfToken } from "../../../lib/api"
import {
  requestCloudflareAccess,
  takeCloudflareReturn,
  useDnsRecords,
} from "../../../lib/cloudflare"
import type { CloudflareDnsRecord, CloudflareZone } from "@ploydok/shared"

const originalFetch = globalThis.fetch
const timestamp = "2026-01-01T00:00:00Z"
const zone: CloudflareZone = {
  id: "zone-a",
  name: "example.com",
  status: "active",
  accountId: null,
  accountName: null,
  plan: null,
}
const mx: CloudflareDnsRecord = {
  id: "mail",
  type: "MX",
  name: zone.name,
  content: "mail.example.com",
  proxied: false,
  ttl: 3600,
  priority: 10,
  modified_on: timestamp,
}

function intercept(response: object) {
  const calls: Array<string> = []
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(input instanceof Request ? input.url : String(input))
      .pathname
    if (path === "/auth/csrf")
      return Promise.resolve(Response.json({ token: "fixture" }))
    calls.push((init?.method ?? "GET") + " " + path)
    return Promise.resolve(Response.json(response))
  }) as typeof fetch
  return calls
}

function DnsFixture({
  refreshZones,
}: {
  refreshZones: () => Promise<unknown>
}) {
  const records = useDnsRecords("dev", zone.id)
  return (
    <DnsPanel
      org="dev"
      zone={zone}
      records={records}
      zones={[zone]}
      onZoneChange={() => undefined}
      refreshZones={refreshZones}
    />
  )
}

function renderDns(refreshZones = () => Promise.resolve({ error: null })) {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity } },
  })
  client.setQueryData(["cloudflare", "dev", "records", zone.id], [mx])
  return render(
    <QueryClientProvider client={client}>
      <DnsFixture refreshZones={refreshZones} />
    </QueryClientProvider>
  )
}

describe("Cloudflare workspace", () => {
  afterEach(() => {
    cleanup()
    globalThis.fetch = originalFetch
    invalidateGetCache()
    resetCsrfToken()
    takeCloudflareReturn()
  })

  it("refreshes both the zone list and the records of the displayed zone", async () => {
    const calls = intercept({
      records: [{ ...mx, content: "new.example.com" }],
    })
    let refreshed = 0
    const view = renderDns(() => {
      refreshed++
      return Promise.resolve({ error: null })
    })
    const button = view.getByRole("button", {
      name: "Refresh zones and DNS records",
    })
    fireEvent.click(button)
    expect(button.getAttribute("aria-busy")).toBe("true")
    expect(await view.findByText("new.example.com")).toBeTruthy()
    expect(refreshed).toBe(1)
    expect(calls).toEqual(["GET /orgs/dev/cloudflare/zones/zone-a/records"])
  })

  it("shows both MX priorities for review before publishing anything", () => {
    const calls = intercept({})
    const view = renderDns()
    fireEvent.click(view.getByRole("button", { name: /^Edit MX/ }))
    const dialog = within(view.getByRole("dialog"))
    fireEvent.change(dialog.getByLabelText("Priority"), {
      target: { value: "20" },
    })
    const review = dialog.getByRole<HTMLButtonElement>("button", {
      name: "Review DNS change",
    })
    expect(review.type).toBe("submit")
    // Happy DOM rejects valid numeric inputs with an empty step attribute.
    // Exercise the review handler independently of native form validation.
    fireEvent.submit(review.form!)
    expect(dialog.getByText("Before").nextElementSibling?.textContent).toBe(
      "10"
    )
    expect(dialog.getByText("After").nextElementSibling?.textContent).toBe("20")
    expect(calls).toEqual([])
  })

  it("opens credential repair directly and requires a valid replacement", () => {
    const view = render(
      <QueryClientProvider client={new QueryClient()}>
        <OAuthClientForm
          client={{
            configured: true,
            clientId: "client-demo",
            redirectUri: "http://localhost:5173/cloudflare/callback",
          }}
          credentialsOnly
          onSaved={() => undefined}
        />
      </QueryClientProvider>
    )
    expect(view.getByLabelText("Client secret")).toBeTruthy()
    expect(view.queryByRole("button", { name: "Back" })).toBeNull()
    const id = view.getByLabelText("Client ID")
    fireEvent.change(id, { target: { value: "invalid id" } })
    expect(id.getAttribute("aria-invalid")).toBe("true")
    expect(
      view
        .getByRole("button", { name: "Check and save" })
        .hasAttribute("disabled")
    ).toBe(true)
  })

  it("preselects requested tunnel access and keeps the existing grant until confirmation", () => {
    const calls = intercept({})
    const view = render(
      <AccessForm
        org="dev"
        initial={["dns", "cdn"]}
        requireChange
        requested="tunnels"
        submit="Update"
      />
    )
    const tunnels = view.getByRole("checkbox", { name: "Tunnels" })
    const update = view.getByRole("button", { name: "Update" })
    expect(view.getAllByRole("checkbox")[0]).toBe(tunnels)
    expect(tunnels.getAttribute("aria-checked")).toBe("true")
    expect(update.hasAttribute("disabled")).toBe(false)
    fireEvent.click(tunnels)
    expect(update.hasAttribute("disabled")).toBe(true)
    expect(calls).toEqual([])
  })

  it("remembers the originating tab or storage form for one OAuth return", async () => {
    intercept({ url: "https://example.com/authorize" })
    for (const origin of [
      "tunnels",
      "dns",
      "applications",
      "storage",
    ] as const) {
      await requestCloudflareAccess("dev", ["dns"], origin)
      expect(takeCloudflareReturn()).toBe(origin)
      expect(takeCloudflareReturn()).toBeUndefined()
    }
  })

  for (const [trigger, confirm, endpoint] of [
    ["Remove OAuth", "Remove OAuth", "/connection/oauth"],
    ["Disconnect", "Disconnect completely", "/connection"],
  ] as const) {
    it(`sends ${trigger} only to its own endpoint after confirmation`, async () => {
      const calls = intercept({})
      const view = render(
        <QueryClientProvider client={new QueryClient()}>
          <ConnectionSheet
            org="dev"
            zones={[zone]}
            open
            returnTo="applications"
            onOpenChange={() => undefined}
            onReturnFocus={() => undefined}
            connection={{
              connected: true,
              method: "oauth",
              accountId: null,
              hasApiToken: true,
              client: {
                configured: true,
                canManage: true,
                redirectUri: "http://localhost:5173/cloudflare/callback",
              },
              oauth: {
                status: "active",
                features: ["dns"],
                grantedBy: null,
                grantedAt: timestamp,
                refreshedAt: timestamp,
              },
            }}
          />
        </QueryClientProvider>
      )
      fireEvent.click(view.getByRole("button", { name: trigger }))
      expect(calls).toEqual([])
      fireEvent.click(view.getByRole("button", { name: confirm }))
      await waitFor(() =>
        expect(calls).toEqual(["DELETE /orgs/dev/cloudflare" + endpoint])
      )
    })
  }
})
