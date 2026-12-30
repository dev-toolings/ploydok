// SPDX-License-Identifier: AGPL-3.0-only
import { CLOUDFLARED_VERSION } from "@ploydok/shared"
import { protectServiceSecrets } from "../services/service-secrets"
import { connectorToken } from "./tunnel-client"
import { CloudflareError } from "./client"

export const CONNECTOR_TEMPLATE = "cloudflared"
const marker = "__PLOYDOK_CLOUDFLARE_INPUT__"

// The image entrypoint is already cloudflared, so command only holds arguments.
// No host networking, published ports, shell, external files or privileged mounts.
export const connectorCompose = `services:
  cloudflared:
    image: cloudflare/cloudflared:${CLOUDFLARED_VERSION}
    restart: unless-stopped
    command: ["tunnel", "--no-autoupdate", "run"]
    environment:
      TUNNEL_TOKEN: "${marker}"
`

export function secureConnectorCompose(compose: string, value: string) {
  const token = connectorToken.safeParse(value)
  if (!token.success || !compose.includes(marker))
    throw new CloudflareError("CF_TUNNEL_TOKEN")
  // The token never passes through the catalog or the YAML parser.
  return protectServiceSecrets(compose.replace(marker, token.data), {
    TUNNEL_TOKEN: token.data,
  })
}
