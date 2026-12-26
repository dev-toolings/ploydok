// SPDX-License-Identifier: AGPL-3.0-only
import type { SwarmEnsureSingleNodeRequest } from "@ploydok/agent-proto"

export function singleNodeSwarmRequest(
  platform = process.platform
): SwarmEnsureSingleNodeRequest {
  // OrbStack exposes multiple interfaces to Docker. A single-node manager
  // can advertise loopback. Elsewhere the empty proto string lets Docker
  // choose, whereas a missing field is serialized as the text "undefined".
  return { advertiseAddr: platform === "darwin" ? "127.0.0.1" : "" }
}
