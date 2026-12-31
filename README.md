<p align="center">
  <img src="apps/web/public/logo192.png" width="88" height="88" alt="">
</p>

<h1 align="center">Ploydok</h1>

<p align="center">
  Deploy from Git or a container image. Run apps and databases on your own server.
</p>

<p align="center">
  <a href="#install-on-a-vps">Install</a> ·
  <a href="#screenshots">Screenshots</a> ·
  <a href="#first-deployment">First deployment</a> ·
  <a href="#local-development">Local development</a> ·
  <a href="./OPERATIONS.md">Operations</a>
</p>

[![CI](https://github.com/dev-toolings/ploydok/actions/workflows/ci.yml/badge.svg)](https://github.com/dev-toolings/ploydok/actions/workflows/ci.yml)
[![Integration](https://github.com/dev-toolings/ploydok/actions/workflows/ci-integration.yml/badge.svg)](https://github.com/dev-toolings/ploydok/actions/workflows/ci-integration.yml)
[![Release images](https://github.com/dev-toolings/ploydok/actions/workflows/release-images.yml/badge.svg)](https://github.com/dev-toolings/ploydok/actions/workflows/release-images.yml)
[![License: AGPL-3.0-only](https://img.shields.io/badge/license-AGPL--3.0--only-blue.svg)](./LICENSE)

Ploydok runs on a single Docker Swarm manager. Pick a GitHub repository,
a GitLab project or an OCI image. Configure its domain, database and resource
limits, then follow the rollout and inspect logs in the same workspace.

> [!IMPORTANT]
> Use the [signed server packages](https://github.com/dev-toolings/ploydok/releases)
> for development and controlled staging.
> [Production readiness](OPERATIONS.md#stable-release-gate) is still in progress.

## Install on a VPS

Use a fresh Linux server with systemd, Bash, curl, tar, sha256sum, flock and
sudo access. Pick ARM64 or AMD64 with AVX2. Allow at least 2 GB of RAM and
10 GB of free disk. See [host sizing](#host-requirements) for workloads.

Point a DNS name such as `dashboard.example.org` at the server. Allow inbound
TCP 80 and 443, plus UDP 443 for HTTP/3, and keep the registry port 5000 private. Run this command as
your regular user and enter the DNS name when prompted. It installs the
`ploydok` command and the platform.

```bash
curl -fsSL https://raw.githubusercontent.com/dev-toolings/ploydok/main/install.sh | bash
```

The [install script](install.sh) selects one stable tag and checks
the launcher checksum before calling sudo. If no stable release exists, it
stops before changing the host. The [launcher](installer/get-ploydok.sh)
verifies the package signature for that tag. The [installer](installer/server-release)
checks the five bundled images and preserves existing installations. No GitHub
account or registry credentials are required.

If the installation stops halfway, fix the reported error and run the same
command again: it keeps the secrets already created. If the error says that
services still run, run `ploydok uninstall --yes` first.

1. Open the HTTPS address ending in `/setup` printed by the installer.
2. As root, read the single-use code in `/var/lib/ploydok/secrets/setup-token`.
   Enter it in the masked field and create the owner account. Keep the code
   out of URLs and logs.
3. Choose a [deployment source](#first-deployment). For generated application
   domains, point `*.apps.dashboard.example.org` at the same server.

### Secure the server

The installation ends with a check of the firewall, SSH and security updates,
and offers to fix what it finds. Run it again at any time with
`ploydok security`.

```bash
ploydok security apply --ssh-port=2222
```

| Check | Setting applied |
| --- | --- |
| Firewall | ufw refuses incoming connections, except SSH, 80 and 443. Keep another port with `--allow=PORT/tcp`. |
| SSH root | Root signs in with a key only. |
| SSH passwords | Refused. Only offered when your account already has an SSH key. |
| SSH port | Unchanged by default. Moving it reduces log noise, it does not replace keys. |
| Security updates | Installed automatically by unattended-upgrades. |

Firewall and SSH changes last five minutes. Open a **new** SSH session and run
`ploydok security confirm` to keep them. Without it the previous settings come
back, even after a reboot. If your provider has its own firewall, open the new
SSH port there too.

Ports published by containers bypass ufw, because Docker writes its own rules.
The check lists them. Settings are applied on Debian and Ubuntu only.

<details>
<summary>Existing proxy, unattended installation or a specific version</summary>

If another proxy handles TLS, keep it in place and pass the hostname explicitly.
Forward requests to the local HTTP listener on port 8080, preserving the host
and forwarded scheme. See the [proxy template](installer/templates/nginx-ploydok.conf).

```bash
curl -fsSL https://raw.githubusercontent.com/dev-toolings/ploydok/main/install.sh | bash -s -- --public-host=dashboard.example.org --mode=coexist
```

For a specific version, use the checksum-pinned command in its
[release notes](https://github.com/dev-toolings/ploydok/releases). This also
works for published release candidates. Debian and Ubuntu can install missing
utilities with apt. On other distributions, install jq, iproute2, iptables,
gettext, OpenSSL and CA certificates first.

</details>

## Screenshots

[![Marketplace with Docker service templates and search](.github/assets/screenshots/marketplace.webp)](.github/assets/screenshots/marketplace.webp)

| Choose a source | Configure an OCI image |
| --- | --- |
| [![GitHub, GitLab and Docker onboarding](.github/assets/screenshots/onboarding.webp)](.github/assets/screenshots/onboarding.webp) | [![Image reference and pull policy](.github/assets/screenshots/new-application.webp)](.github/assets/screenshots/new-application.webp) |
| **First workspace** | **Server health** |
| [![Dashboard before the first deployment](.github/assets/screenshots/dashboard.webp)](.github/assets/screenshots/dashboard.webp) | [![Database, agent, Caddy and host metrics](.github/assets/screenshots/monitoring.webp)](.github/assets/screenshots/monitoring.webp) |

<details>
<summary>Inspect disk use, image layers, volumes and build cache</summary>

![Disk usage history and largest consumers](.github/assets/screenshots/disk.webp)

</details>

## First deployment

For GitHub, open **Settings > Git providers > GitHub** or use onboarding.
Choose **Connect my personal account** or **Connect a GitHub organization**.
For an organization, enter its GitHub login and check the owner shown.
Confirm creation on GitHub. Ploydok receives and encrypts the credentials
automatically. Back in Ploydok, select **Install** and grant access only to
the repositories you want to deploy. If prompted, use **Grant to workspace**
in the workspace GitHub settings and confirm ownership on GitHub.

1. Choose **Docker / OCI image** and enter `nginx:alpine` to try a public
   image, or connect a Git provider and select a repository and branch.
2. Set the container port (`80` for the Nginx image). For a Git source,
   check the root directory and build method. Set build variables separately
   from runtime secrets.
3. Review the domain and resource limits, then deploy. Check **Deployments**
   for the result, open the application URL and verify the response.
   **Monitoring** shows the host and running services.

<details>
<summary>GitHub App permissions and organization access</summary>

GitHub repository listing and cloning use short-lived installation access tokens
minted for the selected GitHub App installation. Organization claims use a
separate, short-lived GitHub user authorization only to prove that the user who
started the claim is an administrator of the GitHub organization. The installation
token handles repository access and cloning. Existing GitHub Apps must have
the App permission `Members: read` enabled before an organization can be
claimed. The owner of each existing organization installation must approve the
updated permission on GitHub, then the owner can retry the claim in Ploydok.
Personal `User` installations do not perform an organization membership check,
so they do not need this permission approval. Updating the permission does not
change the existing callback URLs: keep the App's `/github/app/callback` and
`/github/app/setup` values aligned with the configured API origin.

</details>

## Upgrade a packaged server

On v0.1.0, use the installed CLI once to get the new controls.

```bash
sudo ploydok-cli upgrade --version=0.1.1
```

From v0.1.1, instance administrators can open **Ploydok updates** in the
dashboard header. The host checks GitHub every 15 minutes and prepares the
latest stable package in the background. Review the changes, confirm the
version and keep the panel open to follow the restart. Save edits first.
The dashboard offers a manual reload if it detects input.

The same controls are available on the host with the `ploydok` command left by
the [one-line installer](#install-on-a-vps).

| Command | Effect |
| --- | --- |
| `ploydok version` | Print the installed package version. |
| `ploydok status [--json]` | Show the installed version, update state and last check. Prerelease packages show the deployed commit. |
| `ploydok doctor` | Verify five image digests, API readiness and BuildKit access from the API. Stable releases also check the updater. |
| `ploydok update` | Check for a newer stable release, download it and verify its signature without installing. |
| `ploydok upgrade` | Apply the latest stable release. Use `--version=X.Y.Z` to select a newer release explicitly. |
| `ploydok auto on` / `ploydok auto off` | Enable or disable installation after ten minutes without build activity. |
| `ploydok docker status` | Compare Docker with the version tested with this release, and list what an upgrade restarts. |
| `ploydok docker upgrade [--yes]` | Upgrade Docker, Compose, Buildx and containerd to the tested versions. |
| `ploydok security` | Check the firewall, SSH, security updates and public container ports. Fails when something needs attention. |
| `ploydok security apply [--ssh-port=N] [--allow=PORT/tcp]` | Fix them after confirmation. [Details](#secure-the-server). |
| `ploydok uninstall --yes` | Stop Ploydok and archive its data, secrets included, in `/var/backups`. The data also stays in place: `ploydok install` starts again from it. Add `--restore-previous-proxy` to bring back nginx or Apache. |
| `ploydok rollback` | Reinstall the previous signed server package and disable automatic installation. Database migrations remain in place. |

`ploydok docker upgrade` supports Debian and Ubuntu and restarts every
container of the host. Images, volumes and the Swarm stay in place. It asks for
confirmation, refuses to run during a Ploydok build or update, never downgrades,
and starts Docker again if the packages cannot be installed. Closing the
terminal does not interrupt it. The log is `/var/log/ploydok-docker.log`.
Members of the `docker` group run it without a password: that group already
controls the host, and the sudo rule only accepts this one action. On a machine
without a packaged installation, such as a development workstation, install the
command once with `sudo bash installer/docker-engine setup`.

Automatic installation is **off by default**. A pending or running build
blocks installation. The host verifies the package again before applying it.
If installation fails, inspect `ploydok status` and `ploydok doctor` before
retrying. The API only sends limited requests to a host service over a Unix
socket. The service keeps running while the API restarts.

An ingress change requires a single manager and direct Caddy bindings on the
two ports published by the installed stack: 80 and 443, or the ones chosen in
`coexist` and `bootstrap-http` modes (8080 and 8443 by default). The CLI
refuses an unsupported handoff before migration.
When Ploydok owns port 443, upgrades also publish it over UDP for HTTP/3. If
another program already uses UDP 443, HTTP/3 stays disabled. Behind a
Cloudflare proxy, visitors get HTTP/3 from Cloudflare instead.
The old Caddy or its relay can stay active until the last existing connection
closes. The upgrade lock covers that drain.

Every upgrade first dumps the control-plane database to
`/var/lib/ploydok/backups/pre-upgrade-<version>-<date>.sql` (mode 0600) and
stops before migration if the dump fails or is empty. The five newest
dumps are kept. `PLOYDOK_SKIP_DB_SNAPSHOT=1` skips this step. Restoring a dump
is manual: reapplying an active descriptor cannot undo a database migration or
keep a replaced upstream process alive.

## Reference

<details>
<summary>Deployment options, supported stacks and current limits</summary>

## Feature maturity

| Classification | Meaning                                                         |
| -------------- | --------------------------------------------------------------- |
| Stable         | Reachable and covered by production-path release tests          |
| Beta           | Reachable with explicit limitations or incomplete release proof |
| Planned        | Not presented as generally available                            |

| Capability                                                              | Maturity | Current limitation                                           |
| ----------------------------------------------------------------------- | -------- | ------------------------------------------------------------ |
| GitHub application deploys                                              | Beta     | Mandatory release E2E still required                         |
| OCI image deploys                                                       | Beta     | Fresh-onboarding E2E still required                          |
| GitLab deploys                                                          | Beta     | Initial interactive OAuth consent is outside the release gate |
| Domains, logs, shell, environment and storage                           | Beta     | Production isolation journey still requires release proof    |
| Managed databases and rollback                                          | Beta     | Restore and migration rollback evidence remains required     |
| Preview deployments                                                     | Beta     | Pull-request lifecycle coverage is incomplete                |
| Shared environment, scheduled jobs, event webhooks, API tokens and tags | Planned  | Backend/UI maturity varies; not part of the stable milestone |
| Compose application deployment                                          | Planned  | No supported runtime contract yet                            |
| Multi-node Swarm                                                        | Planned  | First release is explicitly single-node                      |

## Features

### Application Deployments

- Deploy web apps, APIs and services from Git repositories.
- Dockerfile and Nixpacks build paths.
- Framework detection from repository files and manifests.
- Runtime env and secret handling for build-time and runtime phases.
- Production deployments and beta preview deployments.
- GitHub provider integration and webhook-driven auto-deploy.
- GitLab project selection and deployment from a connected account.

See [GitHub App permissions](#first-deployment) for organization access.

### Scaling and Rollouts

- Docker Swarm runtime mode for long-lived application services.
- Replica scaling per application.
- Deploy, restart and rollback all update the same Swarm service. The
  `start-first` order starts the new task before stopping the old one.
- Each successful build records its image, port and health check, so a rollback
  restores that exact version with the current environment variables.
- Healthcheck-aware deployment status.
- Runtime reconciliation so stale DB state follows real running services.

### Framework Guardrails

Ploydok adds framework-aware defaults before deploy so common 502s are caught
or repaired early.

- Laravel: `APP_KEY`, safe cache/session defaults when no external store exists.
- Symfony: `APP_SECRET`, `APP_ENV=prod`, `APP_DEBUG=0`.
- PHP: runtime port and web-root handling.
- Next.js: Node runtime defaults and container host binding.
- Hono and Node APIs: host/port/runtime guardrails.
- Python: Django, Flask and FastAPI process defaults.
- Rails and Phoenix: secret key checks.

### Databases and Services

- Provisioned databases managed as runtime resources.
- Connection reveal and database env injection.
- Adminer integration for database inspection.
- Runtime monitoring for app and database containers.

### Marketplace Templates

Marketplace installation resolves `template.toml` variables and environment
values, applies the first declared domain, and preserves its service/port as
the routing entrypoint. The **2026-10-14 snapshot** had **215/568 templates**
passing install-time validation (DSL resolution, runtime selection and Compose
planning). Deployment still depends on each template's runtime requirements.

Measure a cached catalog snapshot with:

```bash
bun run apps/api/scripts/marketplace-catalog-report.ts --json /tmp/marketplace-report.json
```

Add `--refresh` to fetch a new snapshot. Known limits are tracked in
**DEV-355 through DEV-359**: mount support, multiple domains, and unsupported
fields.

New marketplace `${domain}` values use `<slug>-<hash>.<base>`, sharing the app
domain source: `PLOYDOK_DOMAIN_BASE` first, otherwise an IPv4 public host becomes
`<ip-with-hyphens>.sslip.io`, a normal public hostname uses `apps.<hostname>`,
and local development falls back to `demo.localhost`. Generated public URLs use
`PLOYDOK_PUBLIC_SCHEME` and `PLOYDOK_PUBLIC_PORT`, including HTTP on port 8181 in
development or HTTP staging when configured. Caddy matches the hostname alone.
Explicit URLs to unrelated hosts keep their original scheme and port.

Existing installed services keep their stored domains and resolved Compose
values. This change performs no automatic migration and supplies no migration
script; an operator must explicitly reinstall or reconfigure an old service.

Compose dependencies preserve `service_started`, `service_healthy` (an explicit
usable healthcheck is required), and `service_completed_successfully`. Each
dependency edge has its own 300-second wait limit, with serial waits: five
successive waits can therefore take up to 25 minutes. Timeout errors identify
the dependency and its individual wait budget. Completion jobs preserve explicit
`restart: on-failure`; a nonzero exit is terminal immediately only with
`restart: "no"`. Successful existing one-shot jobs are inspected on resume and
are never restarted; resume is refused if the agent cannot inspect them.
Swarm dependency inspection requires an active single-node manager. Multi-node
clusters and unverifiable topologies are explicitly refused because container
health is available only from the local Docker node. API and agent must be
updated together for dependency readiness inspection.
Dependency failures roll back resources created by the deployment. If the
application deployment loses its lease during a wait, it stops creating services
and leaves existing services untouched to protect a successor's resources.
Inspect and reconcile any partial stack before retrying that deployment.

### Observability

- Workspace dashboard with application status, service health and deploy history.
- Monitoring page for runtime status, CPU, memory, uptime, restarts and images.
- Runtime logs and live status updates.
- Health pings and stale/offline agent states.
- Authenticated Prometheus collection, Alertmanager paging and measurable
  deployment/queue/backup SLIs; see the [operations runbooks](./OPERATIONS.md).

### Security and Operations

- Password login, TOTP, backup codes and passkey enrollment.
- WebAuthn passkeys on trusted HTTPS origins.
- HttpOnly access and refresh cookies.
- mTLS between API and agent in production TCP mode.
- Workflow-signed images, immutable digest manifests and promotion without
  rebuilding. Version tags also produce signed server and bootstrap bundles.
- Host CLI for upgrade and uninstall. Fresh-host recovery is not yet certified.

## Supported Stacks

Ploydok is framework-friendly rather than framework-locked. It can deploy any
containerized workload and has extra guardrails for popular stacks.

| Ecosystem                 | Examples                                               |
| ------------------------- | ------------------------------------------------------ |
| JavaScript and TypeScript | Next.js, Hono, Node.js APIs, React frontends           |
| PHP                       | Laravel, Symfony, generic PHP apps                     |
| Python                    | FastAPI, Flask, Django                                 |
| Ruby                      | Rails                                                  |
| Elixir                    | Phoenix                                                |
| JVM                       | Spring Boot through Dockerfile or build tooling        |
| Custom                    | Any app with a Dockerfile or compatible Nixpacks build |

</details>

<details>
<summary>Release channels, CI checks and prereleases</summary>

## Releases

The [release-images workflow](./.github/workflows/release-images.yml) builds
`linux/amd64` and `linux/arm64` images at
`ghcr.io/dev-toolings/ploydok-{api,web,agent,caddy,adminer}`.

| Channel    | Trigger                    | Published image tags                | Gates                                         |
| ---------- | -------------------------- | ----------------------------------- | --------------------------------------------- |
| Stable     | Push `vX.Y.Z` Git tag      | `X.Y.Z`, `latest`                   | All gates                                     |
| Edge       | Push to `main`             | `edge`, `main-<short-sha>`          | All gates                                     |
| Prerelease | Manual dispatch off `main` | Explicit version, e.g. `0.1.0-rc.1` | All gates by default; explicit skip available |

A main push or Git tag always runs the repository quality, Rust security/test,
installer, PostgreSQL/API integration, browser and accessibility gates.
Stable releases and changes to `main` require Kevin's explicit release request.

Every release also builds the images, rejects fixable CRITICAL vulnerabilities
with Trivy, signs the exact digests with keyless cosign, assembles the immutable
`release-images.env` workflow artifact, and promotes those digests without
rebuilding. Reusing a version tag with a different digest is refused; `edge`
and `latest` are the mutable channel aliases.

```text
.------------------------------------.
|  Select ref, version, gate policy  |
'------------------+-----------------'
                   |
                   v
.------------------+-----------------.
|   Quality and integration gates    |
|  Explicit prerelease skip allowed  |
'------------------+-----------------'
                   |
                   v
.------------------+-----------------.
|    Build, Trivy, sign, manifest    |
'------------------+-----------------'
                   |
                   v
.------------------+-----------------.
| Browser gates unless skip selected |
'------------------+-----------------'
                   |
                   v
.------------------+-----------------.
| Promote exact signed image digests |
'------------------------------------'
```

The agent's Rust compilation runs natively on `$BUILDPLATFORM` and
cross-compiles to each target with cargo-chef dependency caching. Do not
reintroduce an emulated Rust compiler. The API runtime installs production
workspace dependencies and excludes esbuild. API, web and agent runtime stages
upgrade OS packages. The image gate remains:

```bash
docker run --rm -e TRIVY_USERNAME -e TRIVY_PASSWORD \
  aquasec/trivy:0.67.2 image --exit-code 1 --ignore-unfixed --severity CRITICAL "$IMAGE"
```

### GitLab release checks

The [browser gate](apps/web/e2e/providers/deploy-gitlab.spec.ts) exercises a
private GitLab.com project. It checks the selected project ID and branch, the
running application and its HTTP response, then stops and deletes the app.
The [public entrypoint checks](apps/web/e2e/accessibility/public-entrypoints.spec.ts)
run against the login page and a separate, unclaimed instance.

Use the GitHub environment `image-release` and restrict it to trusted release
refs. A manual prerelease also needs an allowed ref. Set the environment
variables `PLOYDOK_E2E_HOSTED=true` and `PLOYDOK_E2E_SSH_PORT=2222` for the
[disposable runner](scripts/release-fixture/hosted.sh). Set the following
environment secrets with the prefix `PLOYDOK_E2E_`.

| Secret suffix | Hosted runner setting |
| --- | --- |
| `WEB_URL`, `API_URL`, `FRESH_WEB_URL` | `http://localhost:8080`, `http://localhost:8080/api`, `http://localhost:8081` |
| `TEST_EMAIL`, `TEST_BACKUP_CODE` | A synthetic address ending in `.test` and a random bootstrap seed |
| `GITLAB_REPO_FULL_NAME`, `GITLAB_PROJECT_ID` | Full project path and numeric ID. Its Dockerfile must serve `ploydok-gitlab-delivery-ok` at `/` on port 8080 |
| `SSH_HOST`, `SSH_USER` | `127.0.0.1` and the Linux runner account |
| `SSH_PRIVATE_KEY`, `SSH_KNOWN_HOSTS` | Dedicated client key and the pinned server public key for `[127.0.0.1]:2222` |

Two additional secrets apply only to hosted runs. Store a separate server
key in `PLOYDOK_CI_SSH_HOST_KEY`. Rotate it with the matching known-hosts
entry. Give a GitLab project service account the Reporter role on this
project only. Store its expiring `read_api` and `read_repository` token in
`PLOYDOK_CI_GITLAB_READ_TOKEN` and rotate it in GitLab and GitHub before
expiry. The [connection step](scripts/release-fixture/connect-gitlab.ts)
checks that identity's access and stores the token encrypted for the new owner.
The optional variable `PLOYDOK_E2E_GITLAB_BRANCH` defaults to `main`.

On each hosted run the [setup step](scripts/release-fixture/bootstrap.ts)
derives a fresh password from the seed and submits the first-admin form
through the API. Only a newly issued one-time code goes to the browser.
With hosted mode off, the existing SSH target must already have a connected
owner, a valid unused code and a separate fresh site.

### Development deployments

Use [Ansible for local staging](deploy/README.md) from a clean `main`
checkout. The staging playbook transfers a scanned server package over SSH.
GitHub Actions runs on pull requests to `main`, on pushes to `main` and on
`v*` tags.

### Install a prerelease

For a version with server assets on the [releases page](https://github.com/dev-toolings/ploydok/releases),
follow [Install on a VPS](#install-on-a-vps). A prerelease gets its own version
and leaves `latest` unchanged. The `main` workflow publishes `edge` and
`main-<sha>` images only.

The following checkout-based path uses the private GHCR packages.
On a host with Docker installed, authenticate
in the root Docker credential context used by the installer. Use a token
restricted to `read:packages` for a GitHub account granted access to the
packages; never use a broad personal token:

```bash
read -r -p "GitHub username: " ghcr_user
read -r -s -p "GHCR read:packages token: " ghcr_token
printf '\n'
printf '%s' "$ghcr_token" | sudo docker login ghcr.io \
  -u "$ghcr_user" --password-stdin
unset ghcr_token
```

Use a reviewed checkout at the exact commit recorded by the successful
workflow run. From that checkout on the staging host:

```bash
version=0.1.0-rc.1
release_commit="REPLACE_WITH_THE_40_CHARACTER_WORKFLOW_COMMIT"
sudo env PLOYDOK_REF="$release_commit" \
  PLOYDOK_EXPECTED_COMMIT="$release_commit" PLOYDOK_VERSION="$version" \
  bash installer/bootstrap.sh --version="$version" \
  --image-registry=ghcr.io/dev-toolings --mode=coexist --yes
```

`PLOYDOK_VERSION` is required by the bootstrap when the source ref is a commit;
`--version` selects the installer image tag. Keep cosign verification enabled
for workflow-built prereleases. Choose an [install mode](#install-modes) that
matches the host; `coexist` leaves the existing edge proxy in control.

### Local pipeline fallback

When local release image builds are explicitly authorized, use the
[local release pipeline](./scripts/release-local/README.md):

```bash
scripts/release-local/release.sh --version 0.1.0-rc.local --platform linux/amd64
```

It builds all five images by default, scans each selected platform, and pushes
only with `--push` after every scan passes. Use repeated `--image api`,
`--image web` or another component name to select images. The platform default
matches CI (`linux/amd64,linux/arm64`). Publishing also requires skopeo and a
caller-managed registry login with package-write permission. Version tags are
immutable; versions without `-` require `--allow-stable`. A verification run
without `--push` discards its artifacts by default. To make images available to a staging
host, authenticate the publisher with package-write access and rerun the same
command with `--push`.

Exit traps remove temporary images, exported archives, the dedicated build
cache and Trivy cache, including on failure, and report disk usage before and
after. Shared Docker services, images and builders are preserved; shared helper
images can remain. Do not bypass cleanup or prune another project's cache.

Local images have no signature from the GitHub workflow identity. Install them
only in staging, using the same explicit `--version` and registry login as
above, with `PLOYDOK_INSTALL_SKIP_COSIGN=1` added to the `sudo env` command.

</details>

### Host requirements

The installer requires at least 2 GB of RAM and 10 GB of free disk space. These
values are installation floors for evaluation. The installer warns below 4 GB
of RAM or 20 GB of free disk space.

For a useful single-node installation, size the host for both the Ploydok
control plane and the workloads it will run:

| Usage                                   | CPU    | RAM   | Fast local storage |
| --------------------------------------- | ------ | ----- | ------------------ |
| Evaluation only                         | 2 vCPU | 2 GB  | 20 GB              |
| Small installation, light workloads     | 2 vCPU | 4 GB  | 40-60 GB           |
| Recommended starting point              | 4 vCPU | 8 GB  | 100 GB NVMe        |
| Several applications or frequent builds | 8 vCPU | 16 GB | 200 GB+ NVMe       |

The recommended starting point leaves headroom for BuildKit image builds,
Docker image and registry growth, Prometheus retention, and temporary overlap
during start-first deployments. Application containers and
managed databases consume resources in addition to the control plane. A 4 GB
swap file can absorb short peaks on an 8 GB host, but it is not a substitute
for RAM under sustained load.

The x86-64 CPU must expose AVX2 (x86-64-v3) to the guest. The API and web
images run on Bun. On Proxmox, set the VM CPU type to `host` (or
`x86-64-v3`). The default `kvm64` hides AVX2 and the Bun processes grow until
the kernel OOM killer stops them. Check with
`grep -o -w avx2 /proc/cpuinfo | head -1`.

<details>
<summary>Source installation, private registries and host options</summary>

### Source checkout and private registry

For the signed bootstrap bundle, authenticate to the registry as described
in [Install a prerelease](#install-a-prerelease). Replace `1.2.3` below with an
existing release.

Fork release verification uses `PLOYDOK_IMAGE_REGISTRY` to select the image
registry and `PLOYDOK_COSIGN_IDENTITY_REGEXP` to select the trusted GitHub release
workflow identity. Set both when installing a fork and pass the identity override
again when rerunning the installer or invoking `ploydok-cli`. Adjust the
bootstrap asset download URL and `verify-blob` identity for the fork as well.
For automatic stack
updates, set the identity override in the update service environment. The default
identity trusts
`https://github.com/dev-toolings/ploydok/.github/workflows/release-images.yml`.

```bash
version=1.2.3
alert_webhook_url="https://alerts.example.com/ploydok"
asset="ploydok-bootstrap-${version}.tar.gz"
base="https://github.com/dev-toolings/ploydok/releases/download/v${version}"
curl -fSLO "${base}/${asset}"
curl -fSLO "${base}/${asset}.sha256"
curl -fSLO "${base}/${asset}.sigstore.json"
sha256sum -c "${asset}.sha256"
cosign verify-blob \
  --bundle "${asset}.sigstore.json" \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  --certificate-identity-regexp '^https://github\.com/dev-toolings/ploydok/\.github/workflows/release-images\.yml@refs/tags/v.*$' \
  "${asset}"
tmp_dir="$(mktemp -d)"
tar -C "$tmp_dir" -xzf "$asset"
commit="$(cat "$tmp_dir/COMMIT")"
sudo env PLOYDOK_REF="v${version}" PLOYDOK_EXPECTED_COMMIT="$commit" \
  PLOYDOK_VERSION="$version" PLOYDOK_ALERT_WEBHOOK_URL="$alert_webhook_url" \
  bash "$tmp_dir/bootstrap.sh"
```

Do not pipe a mutable branch directly into a root shell. `edge` remains
available only for controlled development evaluation through the explicit
`PLOYDOK_ALLOW_EDGE=1` opt-in.

Install in coexist mode when another proxy already owns ports 80 and 443:

```bash
sudo env PLOYDOK_REF="v${version}" PLOYDOK_EXPECTED_COMMIT="$commit" \
  PLOYDOK_VERSION="$version" PLOYDOK_ALERT_WEBHOOK_URL="$alert_webhook_url" \
  bash "$tmp_dir/bootstrap.sh" --mode=coexist --yes
```

Alerting is recommended for production and optional to install. Provide
`--alert-webhook-url=<https-url>` or `PLOYDOK_ALERT_WEBHOOK_URL` to enable it;
the receiver must use HTTPS and accept the standard Alertmanager webhook
payload. When omitted on a fresh install, the installer logs a WARN and
disables alerting. An existing receiver is retained when rerunning installation.
Omit `PLOYDOK_ALERT_WEBHOOK_URL` from the examples above if alerts are not needed.

The installer deploys the control plane as a single-node Docker
Swarm stack by default. Docker Compose remains available only for explicit
local and test workflows (`--runtime=compose`).

The installer:

- clones the installer into `/opt/ploydok-installer`;
- installs Docker when missing, unless `--skip-docker-install` is provided;
- creates the `ploydok` system user;
- writes runtime descriptors under `/opt/ploydok`;
- stores mutable data under `/var/lib/ploydok`;
- generates platform secrets and mTLS material;
- configures authenticated Prometheus collection and optional Alertmanager paging;
- verifies the authenticated API scrape and Prometheus-to-Alertmanager discovery;
- verifies receiver reachability when an alert webhook is configured;
- pulls and verifies platform images;
- renders Docker Compose and systemd units;
- starts the platform and waits for health checks;
- installs `ploydok-cli` on the host.

The disaster-recovery candidate is documented in [OPERATIONS.md](./OPERATIONS.md):
signed and encrypted off-host backups, checksum verification, 30-day retention
and a mandatory fresh-host restore drill before production approval.

The [host requirements](#host-requirements) also apply to source installations.

### Install Modes

| Mode             | Use when                                                                        |
| ---------------- | ------------------------------------------------------------------------------- |
| `takeover`       | Ploydok should own ports 80 and 443. Existing nginx/apache config is backed up. |
| `coexist`        | Another edge proxy keeps TLS and forwards to Ploydok on local ports.            |
| `bootstrap-http` | Temporary first setup over HTTP from a controlled VPS security group.           |
| `abort`          | Preflight only. Prints what would happen and exits.                             |

`--unattended` implies `--yes` and defaults to `coexist` when no `--mode` is
given. An explicit `--mode` takes precedence regardless of argument order.

Useful flags:

```bash
--unattended
--manage-firewall
--public-host=example.com
--public-scheme=https
--public-port=443
--http-port=8080
--https-port=8443
--install-dir=/opt/ploydok
--data-dir=/var/lib/ploydok
--version=<tag>
--image-registry=<registry>
--alert-webhook-url=<https-url>
```

For production, use a real HTTPS domain. Browser passkeys require a secure
WebAuthn-compatible origin. Raw HTTP on an IP address is only suitable for
temporary bootstrap access.

## Upgrade workflow for source installations

Run upgrades from the host with the installed CLI:

```bash
sudo ploydok-cli upgrade --version=1.2.3
```

Default upgrades aim to roll the control plane while keeping the data plane
stable. Database rollback compatibility and fresh-host restore remain required
release gates; take an independently stored backup before testing an upgrade.

| Component                                                        | During `upgrade`                       | Notes                                            |
| ---------------------------------------------------------------- | -------------------------------------- | ------------------------------------------------ |
| `ploydok-api`, `ploydok-web`, `ploydok-agent`, `ploydok-adminer` | restarted                              | New images are pulled and applied.               |
| `ploydok-caddy`                                                  | not restarted by default               | Use `--include-data-plane` for ingress releases. |
| `postgres`, `redis`                                              | not restarted unless image tags change | Patch releases usually leave them alone.         |
| User apps                                                        | not touched                            | Runtime app containers keep serving traffic.     |
| User databases                                                   | not touched                            | Provisioned databases keep running.              |

One-time ingress interruption: the first upgrade to a release that ships the
standalone Caddy runtime (commit `4992951` and later) migrates the legacy
`ploydok_caddy` Swarm task to the agent-managed `ploydok-caddy` container.
Every public app is unreachable while the task stops and the container starts
(about 12 seconds observed on staging). Schedule that upgrade in a maintenance
window and announce it to app owners. It happens once per host: later upgrades
do not restart Caddy unless its image or runtime configuration changes.

Safety checks:

- control-plane database snapshot before upgrade;
- compose file backup before upgrade;
- image signature verification;
- readiness check after upgrade;
- rollback to the previous compose file if readiness fails.

Uninstall while preserving data as a tarball:

```bash
ploydok uninstall --yes
```

Restore a previous nginx/apache edge proxy as part of uninstall:

```bash
ploydok uninstall --yes --restore-previous-proxy
```

</details>

## Local Development

For a local checkout, use the following tools.

- Bun 1.3 or newer
- Node.js 22 or newer for tooling
- Docker with Compose and Buildx (OrbStack on Apple Silicon)
- Make and OpenSSL
- Rust stable only for native agent or CLI development. The default setup
  compiles the agent inside Docker.

Install and start everything in one step (dependencies + secrets + local infra +
credential check + migrations + stack verification + dev servers):

```bash
make install
```

`make install` runs `make setup`, then starts the web and API in the foreground
until you press Ctrl-C. Use it on a fresh clone or after changes to infrastructure
or migrations. The first run builds Caddy and compiles the Rust agent, which
can take several minutes.

To prepare the environment and return to the shell without starting either
development server, run:

```bash
make setup
```

Setup installs workspace dependencies, initializes missing local settings,
starts the infrastructure, checks Postgres credentials and runs migrations.
It checks the database journal, Redis, Caddy, the registry and Buildx, then
calls the agent's `HostStats` RPC from the host. A failed probe stops setup.
You can run it again with the same volumes and credentials.

On Linux the API uses `/tmp/ploydok/agent.sock`. A macOS process cannot connect
to a Linux Unix socket through a shared directory. On Mac, Make adds the
[macOS Compose file](infra/docker-compose.macos.yml) and uses mutual TLS on
`127.0.0.1:50051`. The agent creates development certificates under
`~/.ploydok-dev/agent-pki/`. Keep this directory private.

On the first deployment, if Swarm is inactive, the Mac development stack
initializes a single-node manager advertising `127.0.0.1`. This avoids an
ambiguous choice between OrbStack interfaces. Existing clusters are unchanged.

With the servers running, `make check` also probes the API and web and prints
the first-boot URL if no administrator exists:

```
http://localhost:5173/setup
```

That URL needs no token. The first person to submit the form becomes the
admin, then registration closes. Set `PLOYDOK_SETUP_TOKEN_REQUIRED=1` to lock
the form behind a one-shot token. In that mode, outside production the page
asks the API for a setup session and the token is handed over in an `HttpOnly`
cookie. If the API cannot grant a session, `make check` prints the same
`/setup` URL. Enter the configured `PLOYDOK_SETUP_TOKEN` in the form.
For local development, `make secrets-init` writes it to `apps/api/.env.local`.
With the lock enabled and no configured code, the API generates a temporary
link that expires after 30 minutes.

Run the development servers on an already-installed checkout:

```bash
make dev
```

A postgres volume keeps the role password chosen at its first `initdb`, so
rotating `PLOYDOK_PG_PASSWORD` in `apps/api/.env.local` breaks authentication
until the role is realigned. `make db-ensure-auth` detects that mismatch and
repairs it in place, without touching your data.

Local ports:

| Service        | URL                             |
| -------------- | ------------------------------- |
| Web            | `http://localhost:5173`         |
| API            | `http://localhost:3335`         |
| Caddy admin    | `http://127.0.0.1:2020/config/` |
| Local registry | `http://127.0.0.1:5000/v2/`     |
| Postgres       | `127.0.0.1:5434`                |
| Redis          | `127.0.0.1:6381`                |

Useful commands:

```bash
bun test
bun run typecheck
bun run lint
bun run check:spdx
bun run audit:dependencies
bun run db:migrate
bun run db:generate
```

Agent and host CLI:

```bash
cd agent
cargo test
cargo build --release
```

<details>
<summary>Repository layout, runtime and security model</summary>

## Architecture

```text
ploydok/
+-- apps/
|   +-- web/              # React 19, TanStack Start, TanStack Router
|   '-- api/              # Bun, Hono, queues, auth, providers
+-- packages/
|   +-- db/               # Drizzle schema and migrations
|   +-- shared/           # shared Zod schemas and domain types
|   +-- ui/               # shared UI components
|   '-- agent-proto/      # gRPC contract and generated client types
+-- agent/                # Rust agent and host CLI
+-- installer/            # VPS installer, systemd and host templates
+-- infra/                # local Postgres, Redis, Caddy, registry, BuildKit
'-- scripts/              # validation and maintenance scripts
```

Runtime overview:

```text
.-----------------------------------.
|      Browser and Ploydok web      |
'-----------------+-----------------'
                  |
                  v
.-----------------+-----------------.
|            Ploydok API            |
'-----------------+-----------------'
                  |
                  v
.-----------------+-----------------.
|        Rust agent over mTLS       |
'-----------------+-----------------'
                  |
                  v
.-----------------+-----------------.
|       Docker / Docker Swarm       |
'-----------------+-----------------'
                  |
                  v
.-----------------+-----------------.
|  Apps, databases and Caddy routes |
'-----------------------------------'
```

## Security Model

Ploydok is designed for production self-hosting, but the current pre-release
does not yet satisfy every production gate.

- Access token: 10 minutes.
- Refresh token: 7 days, rotating.
- Cookies: `HttpOnly`, `SameSite=Lax`, `Secure` when public origin is HTTPS.
- TOTP and backup codes for second-factor and recovery.
- Passkeys through WebAuthn on secure origins.
- Agent communication protected with mTLS in production TCP mode.
- Secrets encrypted at rest with the configured master key.
- SPDX `AGPL-3.0-only` headers enforced in CI.
- Responsible disclosure: see [SECURITY.md](./SECURITY.md).
- Production SLOs and paging runbooks: see [OPERATIONS.md](./OPERATIONS.md).

</details>

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md). DCO sign-off is required:

```bash
git commit -s
```

## License

Ploydok is licensed under [AGPL-3.0-only](./LICENSE).
