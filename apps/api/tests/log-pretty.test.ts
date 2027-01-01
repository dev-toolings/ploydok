// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "bun:test"
import { formatLogLine } from "../src/log-pretty"

describe("formatLogLine", () => {
  it("shapes an HTTP access line and keeps correlation fields", () => {
    expect(
      formatLogLine({
        level: 30,
        time: 1,
        name: "http",
        msg: "GET /b/42 200 55ms",
        req_id: "r",
      })
    ).toBe("http: GET /b/42 200 55ms  req_id=r")
  })

  it("renders a generic event as key=value without a JSON blob", () => {
    expect(
      formatLogLine({
        level: 20,
        time: 1,
        name: "agent",
        msg: "listContainers",
        kindFilter: "",
      })
    ).toBe('agent: listContainers  kindFilter=""')
  })

  it("quotes values that contain spaces", () => {
    expect(
      formatLogLine({
        msg: "heartbeat failed",
        event: "x",
        detail: "disk full",
      })
    ).toBe('heartbeat failed  event=x detail="disk full"')
  })
})
