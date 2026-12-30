# Ploydok deployment on Proxmox

## VM 237 incremental upgrade

Use the [VM 237 playbook](ansible/pve.yml) for the single managed host
`ploydok-prod-01`. Run these commands from the repository root.
The first compares the committed checkout with the live images and prints
`build` or `reuse` for each one. It does not build, transfer or install anything.
The second requires a clean `main` checkout. Check the reported revision first.
Deploying a branch that lacks changes running on the host would remove them.

```bash
uvx --from ansible-core ansible-playbook -i localhost, deploy/ansible/pve.yml --check
uvx --from ansible-core ansible-playbook -i localhost, deploy/ansible/pve.yml
```

The controller needs Python 3.11+, Bash 4+, Docker
Buildx and `pvecli` configured for VM 237 with QEMU guest agent access.
The guest needs Git, jq, curl, Python 3.8+, Docker with `image save --platform`,
and access to Trivy and its database. The controller connects to the guest on a
TCP port between 20000 and 29999 to send the package. The guest never connects
back, so the workstation firewall needs no rule.

Use fixed RAM on a single-node Swarm host. A change to the memory reported
by the guest can restart the Swarm agent session while a new task waits for
its health check. The task can then appear healthy without a service DNS
entry. The playbook warns about a dynamic balloon range even on a no-op run.
It never changes the VM configuration. On a managed guest, set the balloon
floor to the configured memory in Terraform after checking host capacity.
Verify both values with `pvecli vm show 237 -o json | jq '.config | {memory, balloon}'`.

The [selector](ansible/pve.py) matches each Swarm digest to commit tags
in the VM's loopback registry and compares Git trees. A web-only edit builds
and sends just the web image. A shared package change can affect both JS
images. A protocol change affects the agent and API. If no local commit
proves an image's inputs, that image is rebuilt. Keep the input list and
[its tests](ansible/test_pve.py) aligned with the Dockerfiles.

With unchanged images and installer, the playbook exits without a rollout.
Installer-only changes reuse all five images. During an upgrade, the controller
scans new images and the [guest](ansible/pve-guest.sh) scans the pinned
images it reuses. The guest verifies the transfer checksum, checks that the
running references are unchanged, assembles the standard five-image package
and runs the [server installer](../installer/server-release). It verifies
the platform config digests after installation. The readiness version identifies
the API build and can stay the same after a web-only update.

On the VM, run `sudo ploydok status --json | jq '{current, commit, auto}'`
to check the installed package against the playbook revision. The local
package keeps the version `0.1.0-rc.local` across rollouts. Use the commit
to tell them apart. Run `sudo ploydok doctor` to check the five image
digests, API readiness and BuildKit discovery from the API container.
Keep using Ansible for this host. Only stable packages enable the update timer.

Run `python3 -B deploy/ansible/test_pve.py` for local checks with simulated
Docker commands and a loopback transfer.

## Full package for a separate staging host

The [staging inventory](ansible/staging.json) uses documentation addresses.
Set the address and hostname for a disposable staging host before use. Keep the
production VM out of this inventory. Use a clean `main` checkout,
Bash 4 or newer, jq, Docker Buildx and Ansible Core. The target needs Python 3
and passwordless sudo for the deployment account. Check the ED25519 host
fingerprint against the Proxmox guest agent before trusting it and after each
rebuild. Select your authorized SSH identity with `--private-key` or
`ANSIBLE_PRIVATE_KEY_FILE`. Keep SSH host checking enabled.

```bash
ansible-playbook -i deploy/ansible/staging.json deploy/ansible/install.yml -e ploydok_upgrade=true --check
ansible-playbook -i deploy/ansible/staging.json deploy/ansible/install.yml -e ploydok_upgrade=true
```

Check mode confirms the machine, running service and checkout without building
or transferring anything. An explicit upgrade refuses a blank target or a host
other than `ploydok-staging-01`. Use the [fresh install procedure](#fresh-host-install-with-ansible)
for a new host.

Ansible runs the [local packaging pipeline](../scripts/release-local/README.md)
for Linux AMD64. Trivy must pass for all five images. The controller checks the
archive SHA-256 after transfer and runs the same [server installer](../installer/server-release)
used by releases. The operator trusts the local checkout and authenticated SSH
transfer for this unsigned lab package. No image or tag is published to GitHub.
The target registry listens on loopback. Ploydok checks the platform and config
digest of every image before rollout and verifies the running digests afterward.
Ansible checks `/login` and `/api/health/ready` from the workstation. The packaging
script removes its dedicated builder, test tags and temporary scan cache on
exit. Ansible removes both package directories on success or failure.

On a staging host a changed Caddy digest starts a temporary `ploydok-caddy-handoff`
on the same attachable overlays. The upgrader copies live routes over Unix
sockets and tests the replacement before redirecting new connections. The
agent drains the old process and restores direct host publishing. The upgrader
transfers any route changes back and removes the relay and its rules after
checking the requested image and the primary listener. During rollback the
relay stays available until the previous primary can serve traffic again.

This handoff requires Docker's userland proxy, `ss`, IPv4 and IPv6
iptables, wildcard TCP bindings and free temporary ports 62880 and 62881.
Direct network access to the temporary ports is blocked before publishing.
During the switch Docker can present a proxy address to Caddy.

### Long-lived WebSockets on a staging host

The original Caddy keeps its existing client sockets while the new image
accepts new HTTP and HTTPS connections on the relay. The agent checks both
TCP socket tables before stopping the original listener. A WebSocket can
outlive the upgrade. In that case Ploydok verifies the running relay's image,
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
outside the package upgrade have separate connection lifecycles.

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

The package installs the CLI, ingress helper, descriptor tools and verifier.
The destination must already have the packaged upgrade launcher, the Swarm
descriptor and its local registry. The upgrade preserves the setup policy and
credentials. The CLI validates the full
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
Before the migrations it writes a SQL dump to `/var/lib/ploydok/backups` and keeps
the newest five. Rollback leaves applied SQL in place, so use migrations that also
work with the previous images. Restoring a dump is a manual step.
Public releases require the workflow signature checked by the release launcher.

## Post-deploy smoke test

After a successful upgrade on a staging host, Ansible runs `bun scripts/staging/smoke.ts`. It redeploys a reference app through the
public API, waits for its build and requires its public URL to answer
`ploydok-smoke …`. The app in `scripts/staging/smoke-app/` reproduces the
conditions that broke real deploys: a slim Node image without curl or wget, a
Dockerfile `ARG` without default, and a non-root process writing to `/tmp`.
A failed smoke test fails the play after the upgrade has been applied. Read the reported build error before retrying.

One-time setup on the staging instance:

1. Create an app from the `dev-toolings/ploydok` repository, branch `main`,
   root directory `scripts/staging/smoke-app`, build method Dockerfile,
   runtime port 8080. Turn off deploy on push. Use the directory present
   on the selected commit. Follow [GP-06](../.usecase-e2e/git-providers/GP-06-first-organization.md)
   for the first organization setup and cleanup after each test.
2. Add `SMOKE_BUILD_TOKEN` in the build phase. Use a public marker. The app
   prints this value in the HTTP response.
3. Create an API token with the `apps:read` and `apps:deploy` scopes
   (`apps:write` as well for the self-provisioning keys below).
4. On the operator machine, write `~/.config/ploydok/smoke.env` (mode 0600):

   ```bash
   PLOYDOK_SMOKE_URL=http://staging.example.com
   PLOYDOK_SMOKE_APP_ID=<id of the smoke app>
   PLOYDOK_SMOKE_TOKEN=<API token>
   # Optional: recreate the app when someone deletes it from the UI.
   PLOYDOK_SMOKE_ORG_ID=<organization id>
   PLOYDOK_SMOKE_REPO=dev-toolings/ploydok
   PLOYDOK_SMOKE_ROOT_DIR=scripts/staging/smoke-app
   PLOYDOK_SMOKE_INSTALLATION_ID=<GitHub installation id>
   PLOYDOK_SMOKE_BRANCH=main
   ```

Without this file or equivalent environment variables the script prints a warning and skips the smoke test.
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

On a fresh staging host, the same inventory selects a locally scanned package.
Omit the upgrade flag. This mode is restricted to controlled staging. Read
the initial setup code as root in `/var/lib/ploydok/secrets/setup-token`.

```bash
ansible-playbook -i deploy/ansible/staging.json deploy/ansible/install.yml
```

Private images need `-e ploydok_registry_user=<user>` and
`-e ploydok_registry_token=<token>`, a token limited to `read:packages`. Pass
it from a vault or the environment, never from an inventory file.

A second run on a host whose control plane is up skips the installer.
