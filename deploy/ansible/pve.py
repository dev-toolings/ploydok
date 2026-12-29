# SPDX-License-Identifier: AGPL-3.0-only
"""Select, scan and deliver a local Ploydok upgrade to the dedicated Proxmox VM."""

import argparse
import base64
import hashlib
import http.server
import ipaddress
import json
import os
import re
import shlex
import shutil
import socket
import ssl
import subprocess
import tarfile
import tempfile
import threading
import time
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
VM_ID = "237"
IMAGES = ("api", "web", "agent", "caddy", "adminer")
GUEST = Path(__file__).with_name("pve-guest.sh")


def read(*args: str) -> str:
    return subprocess.check_output(args, cwd=ROOT, text=True).strip()


def swarm_memory_warning() -> str | None:
    """Keep resource advice separate from image selection and upgrade safety checks."""
    try:
        config = json.loads(read("pvecli", "vm", "show", VM_ID, "-o", "json"))["config"]
        memory = int(config["memory"])
        floor = int(config.get("balloon", 0))
    except (subprocess.CalledProcessError, KeyError, TypeError, ValueError):
        return f"WARNING: could not verify the memory policy of VM {VM_ID}."
    if 0 < floor < memory:
        return (
            f"WARNING: VM {VM_ID} memory can vary from {floor} to {memory} MiB. "
            "A Swarm session change during startup can leave a healthy task without "
            "service discovery. Configure fixed memory in Terraform."
        )
    return None


def affected(path: str) -> set[str]:
    """Local COPY inputs and build contexts, excluding discarded workspace code."""
    if path == ".dockerignore":
        return {"api", "web", "agent"}
    if path in (
        "package.json",
        "bun.lock",
        "apps/api/package.json",
        "apps/web/package.json",
    ):
        return {"api", "web"}
    if path.startswith("apps/api/"):
        return {"api"}
    if path.startswith("apps/web/") or path in ("turbo.json", "tsconfig.base.json"):
        return {"web"}
    if path.startswith("packages/"):
        if path.endswith("/package.json"):
            return {"api", "web"}
        if path.startswith("packages/ui/"):
            return {"web"}
        if path.startswith("packages/agent-proto/proto/"):
            return {"agent", "api"}
        if path.startswith(
            ("packages/agent-proto/", "packages/db/", "packages/app-auditor/")
        ):
            return {"api"}
        return {"api", "web"}
    if path.startswith("agent/"):
        return {"agent"}
    for image in ("caddy", "adminer"):
        if path in (
            f"infra/{image}/Dockerfile",
            f"infra/{image}/Dockerfile.dockerignore",
            f"infra/{image}/.dockerignore",
        ):
            return {image}
    if path == "infra/adminer/index.php":
        return {"adminer"}
    return set()


def agent_exec(command: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [
            "pvecli",
            "--timeout",
            "45m",
            "vm",
            "agent",
            "exec",
            VM_ID,
            "--wait",
            "44m",
            "--poll",
            "1s",
            "--shell",
            command,
        ],
        check=False,
        capture_output=True,
        text=True,
    )


def recover_upgrade(run: str, commit: str, deadline: float) -> str:
    # QEMU keeps the command running if the client loses exec-status. Only
    # observe this exact invocation. Never submit the installer a second time.
    probe = f"""if test -s {run}/pid && kill -0 "$(cat {run}/pid)" 2>/dev/null && ! test -f {run}/exit; then echo running
elif test -f {run}/exit; then cat {run}/exit
else echo unknown; fi"""
    while True:
        result = agent_exec(probe)
        status = result.stdout.strip()
        if result.returncode:
            raise SystemExit("VM 237 upgrade outcome unknown: guest probe failed")
        if status != "running":
            break
        if time.monotonic() >= deadline:
            raise SystemExit("VM 237 upgrade outcome unknown: guest result unavailable")
        time.sleep(2)
    if not status.isdecimal():
        raise SystemExit("VM 237 upgrade outcome unknown: no guest receipt")
    if status != "0":
        raise SystemExit(f"VM 237 upgrade failed: guest exited with status {status}")
    refs, origins = inventory(guest("inspect"))
    if not all(commit in origins[image] for image in IMAGES):
        raise SystemExit("VM 237 upgrade failed: active revision differs from receipt")
    print("Recovered verified VM 237 upgrade after losing the agent response")
    return "\n".join(f"Verified {k} {refs[k].split('@')[1]}" for k in IMAGES)


def guest(*args: str) -> str:
    command = f"bash -s -- {shlex.join(args)} <<'PLOYDOK_PVE'\n{GUEST.read_text()}\nPLOYDOK_PVE"
    if args[0] != "upgrade":
        result = agent_exec(command)
        if result.returncode:
            raise SystemExit(f"VM 237 {args[0]} failed: {result.stderr[-1800:]}")
        return result.stdout

    # Keep only the PID and exit status in private, per-invocation tmpfs.
    # The child exits after verification and cleanup, including on failure.
    run = f"/run/ploydok-pve-{uuid.uuid4().hex}"
    tracked = f"""umask 077
mkdir {run} && echo $$ > {run}/pid || exit 1
set +e
{command}
rc=$?
echo "$rc" > {run}/pending && mv {run}/pending {run}/exit || exit 1
exit "$rc"
"""
    deadline = time.monotonic() + 44 * 60
    result = agent_exec(tracked)
    try:
        if result.returncode:
            return recover_upgrade(run, args[1], deadline)
        return result.stdout
    finally:
        # A still running command owns its receipt until it finishes.
        cleanup = agent_exec(
            f"if test -f {run}/exit; then rm {run}/pid {run}/exit && rmdir {run}; fi"
        )
        if cleanup.returncode:
            print(f"VM 237: could not confirm receipt cleanup at {run}")


def inventory(output: str) -> tuple[dict[str, str], dict[str, set[str]]]:
    refs, origins = {}, {}
    for line in output.splitlines():
        name, ref, *commits = line.split()
        if (
            name not in IMAGES
            or name in refs
            or not re.fullmatch(
                rf"127\.0\.0\.1:5000/ploydok-{name}@sha256:[0-9a-f]{{64}}", ref
            )
            or any(not re.fullmatch("[0-9a-f]{40}", sha) for sha in commits)
        ):
            raise ValueError("Invalid VM 237 image inventory")
        refs[name], origins[name] = ref, set(commits)
    if set(refs) != set(IMAGES):
        raise ValueError("Incomplete VM 237 image inventory")
    return refs, origins


def select(origins: dict[str, set[str]], commit: str) -> tuple[list[str], bool]:
    # Compare trees, not a merge base. A lab build can come from another branch.
    reuse = set()
    installer_current = False
    for base in set.union(*origins.values()):
        if subprocess.run(
            ["git", "cat-file", "-e", base + "^{commit}"],
            cwd=ROOT,
            check=False,
            stderr=subprocess.DEVNULL,
        ).returncode:
            continue
        paths = read(
            "git", "diff", "--no-renames", "--name-only", "-z", base, commit, "--"
        ).split("\0")
        changed = set().union(*(affected(path) for path in paths))
        matches = {image for image in IMAGES if base in origins[image]}
        reuse.update(matches - changed)
        if len(matches) == len(IMAGES) and not any(
            p.startswith("installer/") and not p.startswith("installer/tests/")
            for p in paths
        ):
            installer_current = True
    return [image for image in IMAGES if image not in reuse], not installer_current


def clean_main(commit: str) -> None:
    if (
        read("git", "branch", "--show-current") != "main"
        or read("git", "rev-parse", "HEAD") != commit
        or read("git", "status", "--porcelain")
    ):
        raise SystemExit("VM 237 requires a clean, unchanged main checkout")


def prepare(
    directory: Path, commit: str, build: list[str], refs: dict[str, str]
) -> Path:
    if build:
        args = [
            "bash",
            "scripts/release-local/release.sh",
            "--version",
            "0.1.0-rc.local",
            "--platform",
            "linux/amd64",
        ]
        for image in build:
            args.extend(["--image", image])
        subprocess.run(
            args,
            cwd=ROOT,
            check=True,
            env={**os.environ, "PLOYDOK_PVE_EXPORT_DIR": str(directory)},
        )
    bundle = directory / "delivery.tar"
    subprocess.run(
        [
            "git",
            "archive",
            "--format=tar",
            "-o",
            bundle,
            commit,
            "--",
            "installer",
            ":(exclude)installer/tests",
            "scripts/release-local/scan.sh",
            "scripts/release-server/package.sh",
        ],
        cwd=ROOT,
        check=True,
    )
    with tarfile.open(bundle, "a") as archive:
        for image in IMAGES:
            prior = directory / image
            prior.write_text(refs[image])
            add_file(archive, prior, f"prior/{image}")
        for image in build:
            add_file(archive, directory / f"{image}.tar", f"{image}.tar")
    return bundle


def add_file(archive: tarfile.TarFile, path: Path, name: str) -> None:
    # Do not send the workstation's user and group names in tar headers.
    entry = tarfile.TarInfo(name)
    entry.size = path.stat().st_size
    with path.open("rb") as data:
        archive.addfile(entry, data)


def deliver(bundle: Path, commit: str, ip: str) -> None:
    # There is no SSH deployment identity on this guest. Use the authenticated
    # guest agent for the certificate and checksum, and HTTPS for the payload.
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as route:
        route.connect((ip, 5000))
        local = route.getsockname()[0]
    with bundle.open("rb") as file:
        digest = hashlib.file_digest(file, "sha256").hexdigest()
    cert, key = bundle.parent / "cert.pem", bundle.parent / "tls.pem"
    subprocess.run(
        [
            "openssl",
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-days",
            "1",
            "-subj",
            "/CN=agent-local",
            "-addext",
            f"subjectAltName=IP:{local}",
            "-keyout",
            key,
            "-out",
            cert,
        ],
        check=True,
        stderr=subprocess.DEVNULL,
    )
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(cert, key)

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path != "/delivery.tar":
                return self.send_error(404)
            self.send_response(200)
            self.send_header("Content-Length", str(bundle.stat().st_size))
            self.end_headers()
            with bundle.open("rb") as data:
                shutil.copyfileobj(data, self.wfile, 1024 * 1024)

    class PrivateServer(http.server.HTTPServer):
        def get_request(self):
            sock, peer = super().get_request()
            if peer[0] != ip:
                sock.close()
                raise OSError("Unexpected peer")
            # Bound only the bulk transfer. Auto-tuning can queue several MiB
            # on the lab uplink and starve dashboard and guest-agent requests.
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, 64 * 1024)
            sock.settimeout(180)
            return context.wrap_socket(sock, server_side=True), peer

    with PrivateServer((local, 0), Handler) as server:
        url = f"https://{local}:{server.server_port}/delivery.tar"
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            result = guest(
                "upgrade",
                commit,
                digest,
                url,
                base64.b64encode(cert.read_bytes()).decode(),
            )
            for line in result.splitlines():
                if line.startswith(("Verified ", "PASS reused ", "/dev/")):
                    print(line)
        finally:
            server.shutdown()
            worker.join()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--check", action="store_true")
    mode.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    commit = read("git", "rev-parse", "HEAD")
    if args.apply:
        clean_main(commit)
    ip = ipaddress.IPv4Address(read("pvecli", "vm", "ip", VM_ID))
    if not ip.is_private or ip.is_loopback or ip.is_link_local:
        raise SystemExit("Expected a private IPv4 address for VM 237")
    refs, origins = inventory(guest("inspect"))
    build, installer = select(origins, commit)
    print(f"VM 237 | committed revision {commit}")
    if warning := swarm_memory_warning():
        print(warning)
    print(
        "Matching server packages:",
        ", ".join(sorted(set.intersection(*origins.values()))) or "none",
    )
    for name in IMAGES:
        action = "build" if name in build else "reuse"
        print(f"{name}: {action} (active {refs[name]})")
    if not build and not installer:
        print("Already current")
        return
    if args.check:
        print("Would upgrade VM 237")
        return
    with tempfile.TemporaryDirectory(prefix="ploydok-pve.") as tmp:
        bundle = prepare(Path(tmp), commit, build, refs)
        clean_main(commit)
        deliver(bundle, commit, str(ip))
    print("Upgraded VM 237")


if __name__ == "__main__":
    main()
