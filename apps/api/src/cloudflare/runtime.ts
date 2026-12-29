// SPDX-License-Identifier: AGPL-3.0-only
import type { Db } from "@ploydok/db"
import { CLOUDFLARED_VERSION } from "@ploydok/shared"
import { pickCaddyIngressContainer } from "../caddy/attachment"
import { getSharedAgent, getSharedCaddy } from "../debug/singletons"
import { env } from "../env"
import {
  deleteService,
  installFromTemplate,
  startService,
  stopService,
} from "../services/marketplace-orchestrator"
import { CloudflareError } from "./client"
import { CONNECTOR_TEMPLATE } from "./connector"

export interface TunnelRuntime {
  install(
    orgId: string,
    userId: string,
    name: string,
    token: string
  ): Promise<string>
  action(
    userId: string,
    serviceId: string,
    action: "start" | "stop" | "delete"
  ): Promise<void>
  origin(): Promise<string>
  routeHost(appId: string): Promise<string | null>
}

export function productionTunnelRuntime(db: Db): TunnelRuntime {
  return {
    async install(projectId, userId, name, token) {
      const row = await installFromTemplate(
        { db, agent: getSharedAgent() },
        userId,
        {
          name,
          projectId,
          templateId: CONNECTOR_TEMPLATE,
          templateVersion: CLOUDFLARED_VERSION,
          compose: "",
          connectorToken: token,
        }
      )
      return row.id
    },
    async action(userId, serviceId, action) {
      const operation = {
        start: startService,
        stop: stopService,
        delete: deleteService,
      }[action]
      await operation({ db, agent: getSharedAgent() }, userId, serviceId)
    },
    async origin() {
      const { containers } = await getSharedAgent().listContainers({
        kindFilter: "",
      })
      const caddy = pickCaddyIngressContainer(containers)
      if (!caddy || caddy.status !== "running")
        throw new CloudflareError("CF_ORIGIN", 409)
      const name = caddy.name.replace(/^\//, "")
      return `${env.PLOYDOK_PUBLIC_SCHEME}://${name}:${env.PLOYDOK_PUBLIC_SCHEME === "https" ? 443 : 80}`
    },
    routeHost: (id) => getSharedCaddy().getRouteHost(id),
  }
}
