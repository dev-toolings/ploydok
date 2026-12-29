// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "bun:test"
import { ContainerCreateRequest, HostStatsResponse, protobufPackage } from "./index"

describe("agent proto exports", () => {
  it("preserves device capacity separately from the filesystem", () => {
    const stats = HostStatsResponse.create({
      diskDeviceBytes: 80 * 1024 ** 3,
      diskTotalBytes: 82086711296,
    })
    const decoded = HostStatsResponse.decode(HostStatsResponse.encode(stats).finish())
    expect(decoded.diskDeviceBytes).toBe(85899345920)
    expect(decoded.diskTotalBytes).toBe(82086711296)
    expect(HostStatsResponse.decode(new Uint8Array()).diskDeviceBytes).toBe(0)
  })

  it("exposes generated package metadata and message codecs", () => {
    expect(protobufPackage).toBe("ploydok.agent.v1")
    expect(ContainerCreateRequest.encode).toBeFunction()
    expect(ContainerCreateRequest.decode).toBeFunction()
  })
})
