// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from "node:fs"
import type {
  MarketplaceTemplate,
  MarketplaceTemplateFiles,
} from "@ploydok/shared"

export const ADMINER_TEMPLATE_ID = "ploydok-adminer"

/** Name under which the install stores the generated secret of the service. */
export const ADMINER_SECRET_KEY = "launch_secret:password:64"

// The page that locks Adminer on one database. JSON strings are valid TOML
// basic strings, so the file needs no escaping rules of its own.
const indexPhp = readFileSync(new URL("./index.php", import.meta.url), "utf8")

/** Shipped with Ploydok: served without the remote template registry. */
export const adminerTemplate: MarketplaceTemplate = {
  id: ADMINER_TEMPLATE_ID,
  name: "Adminer",
  description:
    "Browse and edit the SQL databases of this workspace. It only opens from a database page in Ploydok, locked on that database.",
  version: "6",
  logoUrl: null,
  tags: ["database", "sql", "ploydok"],
  links: {
    github: "https://github.com/vrana/adminer",
    website: "https://www.adminer.org",
    docs: "https://hub.docker.com/_/adminer",
  },
}

export const adminerTemplateFiles: MarketplaceTemplateFiles = {
  dockerCompose: `services:
  adminer:
    image: adminer:6@sha256:352b9b23fd11edf088515c625a9f3b4fcf8fc5c168d6d021556cfd9ef228dd36
    restart: unless-stopped
    # index.php as router: adminer.php must never answer on its own URL.
    command: ["php", "-S", "[::]:8080", "-t", "/var/www/html", "/var/www/html/index.php"]
    environment:
      PLOYDOK_ADMINER_SECRET: \${launch_secret}
    volumes:
      - ../files/index.php:/var/www/html/index.php:ro
`,
  templateToml: `[variables]
main_domain = "\${domain}"
launch_secret = "\${password:64}"

[[config.domains]]
serviceName = "adminer"
port = 8080
host = "\${main_domain}"

[[config.mounts]]
filePath = "index.php"
content = ${JSON.stringify(indexPhp)}
`,
}
