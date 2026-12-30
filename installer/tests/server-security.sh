#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Decisions only: a real sshd, ufw and systemd need a disposable machine.
set -Eeuo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT
mkdir -p "$tmp"/{keyed,bare}/.ssh
echo 'ssh-ed25519 AAAAC3Nz test' >"$tmp/keyed/.ssh/authorized_keys"
echo '# ssh-ed25519 AAAAC3Nz disabled' >"$tmp/bare/.ssh/authorized_keys"

# shellcheck source=installer/server-security
source "$root/installer/server-security"
has_key "$tmp/keyed"
if has_key "$tmp/bare" || has_key "$tmp/none"; then echo 'a missing key was accepted' >&2; exit 1; fi

sshd=$'port 22\nport 2222\npasswordauthentication no\nkbdinteractiveauthentication yes'
[[ "$(ssh_ports | paste -sd' ')" == '22 2222' ]]
passwords_on
[[ "$(wanted | head -2 | paste -sd' ')" == '22/tcp 2222/tcp' ]]

# A rule limited to one address stays the only SSH rule.
ufw() { printf 'Status: active\n\nTo      Action  From\n22/tcp  ALLOW   192.0.2.1\n2222    LIMIT   Anywhere\n443/tcp DENY    Anywhere\n'; }
allowed 22/tcp && allowed 2222/tcp
if allowed 443/tcp || allowed 80/tcp; then echo 'a closed port was seen as open' >&2; exit 1; fi

# Only what the firewall cuts is announced: no loopback, no Docker port.
ss() {
  cat <<'SS'
udp UNCONN 0 0 127.0.0.53%lo:53 0.0.0.0:* users:(("systemd-resolve",pid=1,fd=1))
udp UNCONN 0 0 192.0.2.5%eth0:68 0.0.0.0:* users:(("systemd-network",pid=1,fd=1))
udp UNCONN 0 0 0.0.0.0:4789 0.0.0.0:*
tcp LISTEN 0 9 0.0.0.0:5432 0.0.0.0:* users:(("postgres",pid=2,fd=1))
tcp LISTEN 0 9 [::]:5432 [::]:* users:(("postgres",pid=2,fd=2))
tcp LISTEN 0 9 [::1]:631 [::]:* users:(("cupsd",pid=3,fd=1))
tcp LISTEN 0 9 0.0.0.0:8080 0.0.0.0:* users:(("docker-proxy",pid=4,fd=1))
tcp LISTEN 0 9 *:2377 *:* users:(("dockerd",pid=5,fd=1))
SS
}
[[ "$(listeners)" == '5432/tcp postgres' ]]

iptables() { echo '-A DOCKER-USER -p tcp -m comment --comment ploydok-loopback-only-5000 -j REJECT'; }
docker() { printf '%s\n' 'ploydok_registry.1.x 0.0.0.0:5000->5000/tcp' 'ploydok-caddy 0.0.0.0:80->80/tcp, [::]:443->443/udp' 'db.1.y 0.0.0.0:5433->5432/tcp, [::]:5433->5432/tcp' 'web 3000/tcp'; }
[[ "$(published)" == '5433/tcp db' ]]

for args in '--ssh-port' '--allow=5432' '--allow=x/tcp' '--force'; do
  if (apply "$args") >/dev/null 2>&1; then echo "accepted $args" >&2; exit 1; fi
done
echo 'Server security decisions OK'
