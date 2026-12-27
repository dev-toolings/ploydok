# Local PVE staging deployment

The existing Ploydok installation on VM 235 stays on its single-node Swarm.
Deploy Shuttle transfers the five locally built images to the VM's existing
loopback registry, then calls Ploydok's upgrader with a digest-pinned manifest.
No GitHub Actions publication is used for these deployments.

The configuration is `deploy/shuttle-staging.json`. The ED25519 host fingerprint
was verified on 2026-12-27 using `pvecli vm agent exec 235` after rebuilding the
VM. Verify the new fingerprint through the guest agent after each rebuild.
Shuttle needs the lab identity configured for the deployment user.

Shuttle only upgrades a host that already runs Ploydok. For a blank VM, use the
playbook in "Staging host with no published image" below. A host initialized
with the standalone server package already has the CLI and its helpers.
Install the staging adapter described below before using Shuttle on VM 235.
No VPS credentials or application secrets are stored locally by this workflow.

Use the `shuttle` on your PATH, installed with `make install` from a Shuttle
checkout that contains `deploy existing-stack`. There is one Shuttle binary for
every project; `SHUTTLE_BIN` overrides it for a one-off test build.

```bash
bash scripts/deploy-shuttle.sh --dry-run
bash scripts/deploy-shuttle.sh
```

Run from a clean, reviewed `main` checkout. The wrapper keeps dated Trivy JSON
reports under `~/.local/state/ploydok/shuttle-scans/` and refuses an image with a
fixable critical vulnerability. Between runs it keeps the pinned scanner image,
the Trivy cache under `~/.cache/ploydok/trivy` (layer analysis dropped above
4 GiB) and Shuttle's `shuttle-ploydok-existing` builder, whose BuildKit cache is
capped at 20 GiB. An unchanged image keeps its running digest and avoids a
service restart. Local application image tags are removed after the run. It never prunes
shared builders, services or unrelated images.

On VM 235 a changed Caddy digest starts a temporary `ploydok-caddy-handoff`
on the same attachable overlays. The upgrader copies live routes over Unix
sockets and tests the replacement before redirecting new connections. The
agent drains the old process and restores direct host publishing. The upgrader
transfers any route changes back and removes the relay and its rules after
checking the requested image and the primary listener. During rollback the
relay stays available until the previous primary can serve traffic again.

This Shuttle path requires Docker's userland proxy, `ss`, IPv4 and IPv6
iptables, wildcard TCP bindings and free temporary ports 62880 and 62881.
Direct network access to the temporary ports is blocked before publishing.
During the switch Docker can present a proxy address to Caddy.

### Long-lived WebSockets on VM 235

The original Caddy keeps its existing client sockets while the new image
accepts new HTTP and HTTPS connections on the relay. The agent checks both
TCP socket tables before stopping the original listener. A WebSocket can
outlive the upgrade. In that case Shuttle verifies the running relay's image,
health and forwarding rules before returning.

An immediate transient systemd service holds the upgrade lock during the
drain. Once the original connections end, the agent replaces the primary.
The service checks the primary, transfers live routes and restores direct
traffic. Clients that connected to the relay stay there until they finish.
Only then does the service remove the relay, its port guards and itself.
Check the state on the VM before starting another upgrade.

```bash
systemctl list-units 'ploydok-caddy-drain-*.service'
docker ps --filter name=ploydok-caddy --format '{{.Names}} {{.Status}}'
```

Keep both containers running during a drain. A later upgrade can proceed
once the drain exits and only `ploydok-caddy` remains. This protects traffic
to an unchanged upstream. Restarting the upstream, reloading Caddy with an
unrelated route change, initial migration from managed tasks and upgrades
outside Shuttle have separate connection lifecycles.

The data plane is a standalone `ploydok-caddy` container managed by the agent.
The zero-replica `ploydok_caddy` Swarm service is its deployment descriptor:
image, bind/volume mounts and direct host-published ports remain in the stack
file. Never scale that descriptor up or connect a managed task to an overlay.
Standalone attachable-overlay endpoints go through Docker manager AttachNetwork;
managed task containers skip that allocation path and can duplicate a VIP/task IP.

The agent migrates legacy Caddy service tasks automatically at startup or on
attachment reconciliation. It preflights the local image and attachable networks,
scales the descriptor to zero, waits for task shutdown, and creates the standalone
container with all project networks. One ingress interruption is expected during
this migration (about 12 seconds on staging): plan a maintenance window for the
first production upgrade that ships this runtime. The shared admin Unix socket, certificate/config volumes and
static bind mount remain intact. `caddy run --resume` restores persisted dynamic
routes after all overlays are attached; API reconciliation also restores routes.

Subsequent project overlay joins/leaves use live container network operations.
They never change the service spec or replace Caddy. Stack deployments preserve
zero replicas, and the agent preserves runtime attachments when the descriptor
network list is reset. Only an image/runtime-configuration change replaces the
standalone container. Docker's `unless-stopped` policy covers daemon restarts;
the agent checks desired state every ten seconds. The agent image needs no Docker
CLI or extra runtime dependency. Explicit stack stop removes Caddy after the agent
has stopped, before waiting for stack network removal. DR quiesce pauses Caddy
alongside workloads so its persistent volumes stop changing during the snapshot.

Projects retain separate data-plane networks. Only ingress joins multiple project
networks. Ports 80/443 bind directly on the host through normal container port
publishing, preserving external client source addresses without Swarm routing-mesh
SNAT. The admin bridge continues using the shared Unix socket and management plane.

`/health/ready` now performs an uncached read-only agent inspection of every project
overlay. `ingress.network_issues` reports `address_collision`, the network, address,
and conflicting VIP/task endpoint. A collision makes ingress degraded and readiness
non-green even if all routes exist. Inspection failure makes ingress down.
A pending runtime revision requires the named handoff container to be healthy
on the requested image, with its serving marker and live HTTP checks. Upgrade
health gates on this readiness contract before verifying manifest digests. IPv4
and IPv6 endpoints are checked against all service VIPs and local task endpoints
under the supported single-node Swarm contract. Compose development is also supported.

See Docker's [managed-container attachment path](https://github.com/moby/moby/blob/a5b58c9/daemon/container_operations.go#L269-L325)
at the staging engine's reported source revision. The previous rollout attachment
implementation in b3ea587 is superseded by this lifecycle contract.

The host must already contain the reviewed `installer/ploydok-cli`,
`installer/migrate-stack-descriptor` at `/usr/local/lib/ploydok/migrate-stack-descriptor`,
[`installer/ingress-handoff`](../installer/ingress-handoff) at `/usr/local/lib/ploydok/ingress-handoff`,
`installer/templates/ploydok-stop-stack.sh` as `/usr/local/lib/ploydok/stop-stack.sh`,
`installer/verify-release-images` at `/usr/local/lib/ploydok/verify-release-images`,
and `scripts/deploy-shuttle/upgrade-host.sh` at
`/usr/local/bin/ploydok-shuttle-upgrade` (root-owned, executable). Install the
[admin bridge configuration](../installer/templates/CaddyAdminProxyfile) at
`/opt/ploydok/CaddyAdminProxyfile` before updating the bridge. The adapter is
restricted to `ploydok-staging-01` and loopback registry images. Install the CLI
before the adapter. The adapter runs `ploydok-cli upgrade --shuttle-staging` and
leaves the setup policy and credentials untouched. The CLI validates the full
candidate and the deployment input before migrations. Both rollout and recovery
leave the existing rootless BuildKit service in place, because redeploying it
resets the profile managed by the agent. The CLI checks the worker image and
queries BuildKit before migration and after deployment or recovery.
It updates the single-node agent
only when its digest changes and checks its running image and health before
deploying the API. This prevents the API from opening its shared connection
while Swarm is replacing the agent. The CLI replaces the active file only
after Swarm convergence, readiness, monitoring and digest checks pass.
On rollout failure it reapplies the active file and checks readiness again.
This staging mode creates no copies or database dumps. Use it only with migrations
that also work with the previous images, since rollback leaves applied SQL in place.
Local unsigned images use the controlled-staging cosign exception. Official
releases continue to require workflow signatures and use the standard upgrade.

## Post-deploy smoke test

After a successful upgrade, `scripts/deploy-shuttle.sh` runs
`scripts/deploy-shuttle/smoke.ts`. It redeploys a reference app through the
public API, waits for its build and requires its public URL to answer
`ploydok-smoke …`. The app in `scripts/deploy-shuttle/smoke-app/` reproduces the
conditions that broke real deploys: a slim Node image without curl or wget, a
Dockerfile `ARG` without default, and a non-root process writing to `/tmp`.
A failed smoke test makes the wrapper exit non-zero; the upgrade itself is
already applied, so read the reported build error before retrying.

One-time setup on the staging instance:

1. Create an app from the `dev-toolings/ploydok` repository, branch `main`,
   root directory `scripts/deploy-shuttle/smoke-app`, build method Dockerfile,
   runtime port 8080. Turn off deploy on push. When the instance has no GitHub
   installation covering `dev-toolings`, use a mirror of that folder that one
   of its installations can read: staging VM 235 uses the private repository
   `MakFly/ploydok-smoke-app` (root directory, branch `main`). Push any change
   of `scripts/deploy-shuttle/smoke-app/` to the mirror as well.
2. Add the variable `SMOKE_BUILD_TOKEN` (any value) with the phase `build`.
3. Create an API token with the `apps:read` and `apps:deploy` scopes
   (`apps:write` as well for the self-provisioning keys below).
4. On the operator machine, write `~/.config/ploydok/smoke.env` (mode 0600):

   ```bash
   PLOYDOK_SMOKE_URL=http://192-168-1-235.sslip.io
   PLOYDOK_SMOKE_APP_ID=<id of the smoke app>
   PLOYDOK_SMOKE_TOKEN=<API token>
   # Optional: recreate the app when someone deletes it from the UI.
   PLOYDOK_SMOKE_ORG_ID=<organization id>
   PLOYDOK_SMOKE_REPO=MakFly/ploydok-smoke-app
   PLOYDOK_SMOKE_INSTALLATION_ID=<GitHub installation id>
   PLOYDOK_SMOKE_BRANCH=main
   ```

Without this file the wrapper prints a warning and skips the smoke test.
Environment variables with the same names override the file. With the
optional keys, the script looks the app up by its name `ploydok-smoke` in the
organization and creates it (steps 1 and 2) when it is missing, so deleting
the smoke app from the UI no longer fails the next deploy.

## Fresh host install with Ansible

`deploy/ansible/install.yml` installs Ploydok on a blank apt-based host. It
runs the repository's installer (`installer/bootstrap.sh`) and adds only what
the installer does not bring: its packages, an optional registry credential
for private images, and a check of the public URL from the workstation.

Development host on a private network, with the mutable `edge` images and
HTTP on port 8080:

```bash
ansible-playbook -i '192.0.2.10,' -u ops deploy/ansible/install.yml \
  -e ploydok_allow_edge=true -e ploydok_mode=bootstrap-http
```

A release takes the commit recorded by the release workflow and its image tag:

```bash
ansible-playbook -i 'ploydok.example.com,' -u root deploy/ansible/install.yml \
  -e ploydok_ref=REPLACE_WITH_THE_40_CHARACTER_WORKFLOW_COMMIT \
  -e ploydok_version=1.2.3
```

### Staging host with no published image

When no image is published, or the host must not pull from GitHub, the
playbook builds the five images from this checkout, scans them with the
same Trivy gate as Shuttle, loads them into the host's Docker store and runs this checkout's installer on them:

```bash
ansible-playbook -i '192.168.1.235,' -u ops --private-key ~/.ssh/id_ed25519_lab \
  deploy/ansible/install.yml -e ploydok_local_images=true \
  -e ploydok_mode=takeover -e ploydok_public_host=192-168-1-235.sslip.io \
  -e ploydok_public_url=http://192-168-1-235.sslip.io \
  -e '{"ploydok_extra_args":["--public-scheme=http"]}'
```

These images are unsigned (`PLOYDOK_INSTALL_SKIP_COSIGN=1` with
`PLOYDOK_INSTALL_PRELOADED_IMAGES=1`): staging only. The playbook also
installs the Shuttle upgrader, so every later deployment is
`bash scripts/deploy-shuttle.sh`. That upgrader refuses any host not named
`ploydok-staging-01`.

Private images need `-e ploydok_registry_user=<user>` and
`-e ploydok_registry_token=<token>`, a token limited to `read:packages`. Pass
it from a vault or the environment, never from an inventory file.

A second run on a host whose control plane is up skips the installer.
