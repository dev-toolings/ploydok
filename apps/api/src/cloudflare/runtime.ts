// SPDX-License-Identifier: AGPL-3.0-only
import type { Db } from "@ploydok/db"
import { CLOUDFLARED_VERSION } from "@ploydok/shared"
import { pickCaddyIngressContainer } from "../caddy/attachment"
import { getSharedAgent, getSharedCaddy } from "../debug/singletons"
import { TUNNEL_PORT } from "../caddy/client"
import {
  deleteService,
  installFromTemplate,
  startService,
  stopService,
} from "../services/marketplace-orchestrator"
import { CloudflareError } from "./client"
import { CONNECTOR_TEMPLATE } from "./connector"
import { waitForAuthoritativeDns } from "./propagation"
import { publishTunnelHosts } from "./tunnel-hosts"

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
  /** Hostnames that Caddy serves to tunnels for this app. */
  tunnelHosts(appId: string): Promise<string[]>
  /** Apply the saved tunnel routes of this app to Caddy. */
  publish(appId: string): Promise<void>
  /** Resolves to false when the name is not public before the deadline. */
  waitForDns(hostname: string, zone: string, deadline: number): Promise<boolean>
  /** Stop answering a custom domain that no longer comes here directly. */
  dropDomain(domainId: string): Promise<void>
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
      return `http://${caddy.name.replace(/^\//, "")}:${TUNNEL_PORT}`
    },
    routeHost: (id) => getSharedCaddy().getRouteHost(id),
    tunnelHosts: (id) => getSharedCaddy().getTunnelHosts(id),
    waitForDns: waitForAuthoritativeDns,
    // Best effort: without its DNS record, the old route gets no visitor.
    dropDomain: (id) =>
      getSharedCaddy()
        .removeRoute("domain-" + id)
        .catch(() => {}),
    async publish(id) {
      try {
        await publishTunnelHosts(db, getSharedCaddy(), id)
      } catch {
        throw new CloudflareError("CF_CADDY", 502)
      }
    },
  }
}
