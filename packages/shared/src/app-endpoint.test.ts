// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from "bun:test"
import { appEndpoint } from "./app-endpoint"

const config = {
  publicScheme: "https" as const,
  publicPort: 443,
  domainBase: "192-168-5-8.sslip.io",
}

test.each(["192-168-5-8", "10-1-2-3", "172-16-0-1", "172-31-254-254"])(
  "uses the LAN HTTP listener for %s and drops the TLS port",
  (ip) => {
    const domainBase = `${ip}.sslip.io`
    expect(
      appEndpoint(`catalogue.${domainBase}`, { ...config, domainBase })
    ).toEqual({
      scheme: "http",
      port: null,
    })
  }
)

test.each([
  "172-15-1-1",
  "172-32-0-1",
  "192-169-1-2",
  "203-0-113-2",
  "10-0-0-256",
])("keeps HTTPS for a public or invalid base %s", (ip) => {
  const domainBase = `${ip}.sslip.io`
  expect(
    appEndpoint(`app.${domainBase}`, { ...config, domainBase }).scheme
  ).toBe("https")
})

test.each([
  "192.168.5.8",
  "other.example.org",
  "x.10-0-0-1.sslip.io",
  "fake192-168-5-8.sslip.io",
  "app.192-168-5-8.sslip.io.example.org",
])("keeps the configured TLS endpoint for %s", (host) => {
  expect(appEndpoint(host, config)).toEqual({ scheme: "https", port: 443 })
})

test("keeps explicitly configured HTTP ports", () => {
  expect(
    appEndpoint("app.192-168-5-8.sslip.io", {
      ...config,
      publicScheme: "http",
      publicPort: 8181,
    })
  ).toEqual({ scheme: "http", port: 8181 })
})
