// SPDX-License-Identifier: AGPL-3.0-only

export type RegistryProviderId =
  "dockerhub" | "ghcr" | "gitlab" | "quay" | "other"

export interface RegistryProvider {
  id: RegistryProviderId
  /** Prefilled host. Empty when only the user knows it. */
  host: string
  /** False when the provider has a single public host. */
  hostEditable: boolean
  /** Page where the user creates a token with pull access. */
  tokenUrl?: string
}

export const REGISTRY_PROVIDERS: ReadonlyArray<RegistryProvider> = [
  {
    id: "dockerhub",
    host: "docker.io",
    hostEditable: false,
    tokenUrl: "https://app.docker.com/settings/personal-access-tokens",
  },
  {
    id: "ghcr",
    host: "ghcr.io",
    hostEditable: false,
    tokenUrl:
      "https://github.com/settings/tokens/new?scopes=read:packages&description=Ploydok",
  },
  {
    id: "gitlab",
    host: "registry.gitlab.com",
    hostEditable: true,
    tokenUrl:
      "https://gitlab.com/-/user_settings/personal_access_tokens?name=Ploydok&scopes=read_registry",
  },
  {
    id: "quay",
    host: "quay.io",
    hostEditable: false,
    tokenUrl: "https://docs.quay.io/glossary/robot-accounts.html",
  },
  { id: "other", host: "", hostEditable: true },
]

const HOST_PROVIDERS: Partial<Record<string, RegistryProviderId>> = {
  "docker.io": "dockerhub",
  "index.docker.io": "dockerhub",
  "registry-1.docker.io": "dockerhub",
  "registry.hub.docker.com": "dockerhub",
  "ghcr.io": "ghcr",
  "registry.gitlab.com": "gitlab",
  "quay.io": "quay",
}

export function registryProviderForHost(host: string): RegistryProviderId {
  const bare = host.replace(/^https?:\/\//, "").replace(/\/.*$/, "")
  return HOST_PROVIDERS[bare.toLowerCase()] ?? "other"
}
