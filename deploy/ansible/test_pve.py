# SPDX-License-Identifier: AGPL-3.0-only
"""Local regression checks. No Proxmox access, Docker daemon or image builds."""

import os
import socket
import subprocess
import tarfile
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import pve

REFS = {
    name: f"127.0.0.1:5000/ploydok-{name}@sha256:{'a' * 64}" for name in pve.IMAGES
}


class Selection(unittest.TestCase):
    def test_dynamic_memory_warns_without_writing_vm_configuration(self):
        response = '{"config":{"memory":"6144","balloon":4096}}'
        with patch.object(pve, "read", return_value=response) as read:
            warning = pve.swarm_memory_warning() or ""
        read.assert_called_once_with("pvecli", "vm", "show", pve.VM_ID, "-o", "json")
        self.assertIn("4096", warning)
        self.assertIn("6144", warning)
        self.assertIn("Swarm", warning)

    def test_fixed_memory_does_not_warn(self):
        for config in (
            '{"memory":6144}',
            '{"memory":"6144","balloon":0}',
            '{"memory":6144,"balloon":"6144"}',
        ):
            with (
                self.subTest(config=config),
                patch.object(pve, "read", return_value='{"config":' + config + "}"),
            ):
                self.assertIsNone(pve.swarm_memory_warning())

    def test_missing_memory_information_keeps_the_check_advisory(self):
        failure = subprocess.CalledProcessError(1, ["pvecli"])
        with patch.object(pve, "read", side_effect=failure):
            self.assertIn("could not verify", pve.swarm_memory_warning() or "")

    def test_build_inputs(self):
        examples = {
            "apps/web/src/page.tsx": {"web"},
            "apps/api/src/routes/apps.ts": {"api"},
            "apps/api/package.json": {"api", "web"},
            "apps/web/package.json": {"api", "web"},
            "bun.lock": {"api", "web"},
            "packages/shared/src/index.ts": {"api", "web"},
            "packages/ui/src/button.tsx": {"web"},
            "packages/db/migrations/next.sql": {"api"},
            "agent/Cargo.lock": {"agent", "api"},
            "packages/agent-proto/proto/agent.proto": {"api", "agent"},
            ".dockerignore": {"api", "web", "agent"},
            "infra/caddy/Dockerfile": {"caddy"},
            "infra/adminer/index.php": {"adminer"},
            "installer/templates/Caddyfile": set(),
            "deploy/README.md": set(),
        }
        for path, want in examples.items():
            with self.subTest(path=path):
                self.assertEqual(pve.affected(path), want)

    def test_inventory_must_have_five_matching_pinned_repositories(self):
        lines = [f"{name} {ref}" for name, ref in REFS.items()]
        self.assertEqual(pve.inventory("\n".join(lines))[0], REFS)
        receipt = "receipt " + "a" * 40
        self.assertEqual(pve.inventory("\n".join([*lines, receipt]))[2], "a" * 40)
        self.assertEqual(pve.inventory("\n".join(lines))[2], "")
        for malformed in (
            [*lines, "receipt null"],
            lines[1:],
            [*lines, lines[0]],
            [*lines[1:], "api " + REFS["web"]],
            [*lines[1:], "api ploydok-api:latest"],
        ):
            with self.assertRaises(ValueError):
                pve.inventory("\n".join(malformed))


class AgentResult(unittest.TestCase):
    """Run the real controller shell locally, dropping only its response."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        script = self.root / "guest.sh"
        script.write_text(
            'if [ "$1" = inspect ]; then\n'
            + "".join(f"echo '{name} {ref} {'a' * 40}'\n" for name, ref in REFS.items())
            + 'else\n  echo upgrade >>calls\n  exit "${3:-0}"\nfi\n'
        )
        self.enterContext(patch.object(pve, "GUEST", script))
        self.run_shell = subprocess.run
        self.enterContext(patch.object(pve.subprocess, "run", self.agent))

    def agent(self, argv, **kwargs):
        self.assertEqual(argv[0], "pvecli")
        command = argv[-1].replace("/run/ploydok-", str(self.root / "ploydok-"))
        result = self.run_shell(["sh", "-c", command], cwd=self.root, **kwargs)
        if "bash -s -- upgrade" in command:
            return subprocess.CompletedProcess(argv, 1, "", "unexpected EOF")
        return result

    def test_disconnect_does_not_repeat_a_verified_upgrade(self):
        # A non-zero controller exit can follow a successful guest exit.
        output = pve.guest("upgrade", "a" * 40)
        self.assertEqual(output.count("Verified "), len(REFS))
        self.assertEqual((self.root / "calls").read_text(), "upgrade\n")
        self.assertEqual(list(self.root.glob("ploydok-*")), [])

    def test_guest_failure_is_not_masked_by_matching_images(self):
        with self.assertRaisesRegex(SystemExit, "guest.*23"):
            pve.guest("upgrade", "a" * 40, "23")
        self.assertEqual((self.root / "calls").read_text(), "upgrade\n")
        self.assertEqual(list(self.root.glob("ploydok-*")), [])

    def test_lost_reply_requires_the_exact_live_revision(self):
        with self.assertRaisesRegex(SystemExit, "revision"):
            pve.guest("upgrade", "b" * 40)
        self.assertEqual((self.root / "calls").read_text(), "upgrade\n")

    def test_disconnect_during_upgrade_waits_for_the_original_result(self):
        run = self.root / "ploydok-pending"
        run.mkdir()
        (run / "pid").write_text(str(os.getpid()))

        def finish(_):
            (run / "exit").write_text("0")

        with patch.object(pve.time, "sleep", side_effect=finish) as wait:
            output = pve.recover_upgrade(
                str(run), "a" * 40, pve.time.monotonic() + 10
            )
        wait.assert_called_once()
        self.assertEqual(output.count("Verified "), len(REFS))
        self.assertFalse((self.root / "calls").exists())

    def test_missing_receipt_fails_closed(self):
        with self.assertRaisesRegex(SystemExit, "no guest receipt"):
            pve.recover_upgrade(str(self.root / "gone"), "a" * 40, 0)

    def test_failed_probe_cannot_confirm_success(self):
        failure = subprocess.CompletedProcess([], 1, "0", "permission denied")
        with (
            patch.object(pve, "agent_exec", return_value=failure) as probe,
            self.assertRaisesRegex(SystemExit, "guest probe failed"),
        ):
            pve.recover_upgrade(str(self.root / "pending"), "a" * 40, 0)
        probe.assert_called_once()


class Deployment(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.repo = self.tmp / "source"
        self.repo.mkdir()
        self.output = self.tmp / "output"
        self.output.mkdir()
        for name in (
            "scripts/release-local/release.sh",
            "scripts/release-local/scan.sh",
            "scripts/release-server/package.sh",
        ):
            target = self.repo / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes((pve.ROOT / name).read_bytes())
        self.enterContext(patch.object(pve, "ROOT", self.repo))
        self.enterContext(
            patch.dict(
                os.environ,
                {
                    "PATH": f"{self.tmp}:{os.environ['PATH']}",
                    "TRACE": str(self.tmp / "calls"),
                    "CI": "",
                    "GITHUB_ACTIONS": "",
                    "PLOYDOK_LOCAL_BUNDLE_DIR": "",
                    "GIT_AUTHOR_NAME": "test",
                    "GIT_AUTHOR_EMAIL": "test@example.invalid",
                    "GIT_COMMITTER_NAME": "test",
                    "GIT_COMMITTER_EMAIL": "test@example.invalid",
                },
            )
        )
        for name, body in (("docker", DOCKER), ("curl", CURL)):
            script = self.tmp / name
            script.write_text("#!/usr/bin/env bash\nset -euo pipefail\n" + body)
            script.chmod(0o700)
        pve.read("git", "init", "-q", "-b", "fixture")
        for file in (
            "install.sh",
            "get-ploydok.sh",
            "docker-engine",
            "server-updates",
            "server-security",
            "ploydok-cli",
            "ploydok-dr",
            "migrate-stack-descriptor",
            "ingress-handoff",
            "verify-restored-platform",
            "verify-release-images",
            "templates/docker-stack.yml",
        ):
            path = self.repo / "installer" / file
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("fixture")
        (self.repo / "install.sh").write_text("fixture")
        (self.repo / "installer/server-release").write_text(
            'test "$*" = "upgrade --version=0.1.0-rc.local" && echo install >>"$TRACE"'
        )
        self.base = self.revision("apps/web/page.ts")
        pve.read("git", "update-ref", "HEAD", self.base)
        self.origins = {name: {self.base} for name in pve.IMAGES}

    def revision(self, file):
        path = self.repo / file
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("changed")
        pve.read("git", "add", "-A")
        return pve.read(
            "git", "commit-tree", pve.read("git", "write-tree"), "-m", "fixture"
        )

    def test_noop_installer_only_and_unknown_image(self):
        self.assertEqual(pve.select(self.origins, self.base, self.base), ([], False))
        self.assertEqual(
            pve.select(self.origins, self.revision("docs/info.md"), self.base),
            ([], False),
        )
        for file in ("installer/install.sh", "install.sh"):
            self.assertEqual(
                pve.select(self.origins, self.revision(file), self.base), ([], True)
            )
        # A failed installer-only upgrade already pushed the tags of its commit.
        failed = self.revision("installer/install.sh")
        origins = {name: {self.base, failed} for name in pve.IMAGES}
        self.assertEqual(pve.select(origins, failed, self.base), ([], True))
        self.assertEqual(pve.select(origins, failed, failed), ([], False))
        self.origins["web"] = {"f" * 40}
        self.assertEqual(pve.select(self.origins, self.base, self.base)[0], ["web"])

    def test_deletion_and_independent_image_revisions(self):
        (self.repo / "apps/web/page.ts").unlink()
        web = self.revision("docs/note.md")
        self.assertEqual(pve.select(self.origins, web, self.base)[0], ["web"])
        self.origins["web"] = {web}
        self.assertEqual(
            pve.select(self.origins, self.revision("apps/api/new.ts"), web)[0],
            ["api"],
        )

    def test_apply_requires_clean_main_and_the_planned_head(self):
        with self.assertRaises(SystemExit):
            pve.clean_main(self.base)
        pve.read("git", "branch", "-m", "main")
        pve.clean_main(self.base)
        with self.assertRaises(SystemExit):
            pve.clean_main("0" * 40)
        (self.repo / "untracked").touch()
        with self.assertRaises(SystemExit):
            pve.clean_main(self.base)

    def test_scan_failure_exports_nothing(self):
        os.environ["FAIL_SCAN"] = "web-oci"
        with self.assertRaises(subprocess.CalledProcessError):
            pve.prepare(self.output, self.base, ["web"], REFS)
        self.assertFalse((self.output / "web.tar").exists())
        log = (self.tmp / "calls").read_text()
        self.assertIn("--input /release/web-oci", log)
        self.assertIn("buildx rm", log)

    def run_guest(self, action, *args):
        self.assertEqual(action, "upgrade")
        result = subprocess.run(
            [
                "bash",
                "-c",
                'source "$1"; shift; upgrade "$@"',
                "test",
                pve.GUEST,
                *args,
            ],
            cwd=self.tmp,
            capture_output=True,
            text=True,
            check=False,
        )
        if result.returncode:
            raise RuntimeError(result.stderr)
        return result.stdout

    def test_only_web_crosses_the_wire_and_all_five_are_checked(self):
        bundle = pve.prepare(self.output, self.base, ["web"], REFS)
        with tarfile.open(bundle) as archive:
            self.assertEqual(
                [n for n in archive.getnames() if n.endswith(".tar")], ["web.tar"]
            )
        send_buffers = []
        sendfile = socket.socket.sendfile

        def observe(sock, file):
            send_buffers.append(sock.getsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF))
            return sendfile(sock, file)

        with (
            patch.object(pve, "guest", self.run_guest),
            patch.object(socket.socket, "sendfile", observe),
        ):
            pve.deliver(bundle, self.base, "127.0.0.1")
        # Linux reports twice the requested send buffer for bookkeeping.
        self.assertEqual(len(send_buffers), 1)
        self.assertLessEqual(send_buffers[0], 2 * 64 * 1024)
        log = (self.tmp / "calls").read_text()
        self.assertEqual(log.count("buildx build"), 1)
        self.assertEqual(
            log.count("--exit-code 1 --ignore-unfixed --severity CRITICAL"), 5
        )
        self.assertEqual(
            log.count("image save --platform linux/amd64 -o scan/image.tar"), 4
        )
        self.assertEqual(log.count("image load --input web.tar"), 1)
        self.assertEqual(log.count("install\n"), 1)

    def test_altered_package_is_never_unpacked(self):
        bundle = pve.prepare(self.output, self.base, ["web"], REFS)

        def altered(sock, _file):
            sock.sendall(b"other content")

        with (
            patch.object(pve, "guest", self.run_guest),
            patch.object(socket.socket, "sendfile", altered),
            self.assertRaisesRegex(RuntimeError, "checksum did NOT match"),
        ):
            pve.deliver(bundle, self.base, "127.0.0.1")
        self.assertNotIn("install\n", (self.tmp / "calls").read_text())

    def test_reused_scan_failure_blocks_installation(self):
        os.environ["FAIL_SCAN"] = "image.tar"
        bundle = pve.prepare(self.output, self.base, [], REFS)
        with (
            patch.object(pve, "guest", self.run_guest),
            self.assertRaises(RuntimeError),
        ):
            pve.deliver(bundle, self.base, "127.0.0.1")
        log = (self.tmp / "calls").read_text()
        self.assertIn("--input /release/image.tar", log)
        self.assertNotIn("buildx", log)
        self.assertNotIn("install\n", log)

    def test_live_digest_change_before_rollout_blocks_installation(self):
        os.environ["DRIFT"] = "1"
        bundle = pve.prepare(self.output, self.base, [], REFS)
        with (
            patch.object(pve, "guest", self.run_guest),
            self.assertRaisesRegex(RuntimeError, "api changed during packaging"),
        ):
            pve.deliver(bundle, self.base, "127.0.0.1")
        log = (self.tmp / "calls").read_text()
        self.assertIn("image save --platform", log)
        self.assertNotIn("install\n", log)
        self.assertEqual(log.count("image rm ghcr.io/"), 5)

    def test_registry_config_must_match_the_package(self):
        os.environ["WRONG_CONFIG"] = "1"
        bundle = pve.prepare(self.output, self.base, [], REFS)
        with (
            patch.object(pve, "guest", self.run_guest),
            self.assertRaisesRegex(RuntimeError, "api config differs from the package"),
        ):
            pve.deliver(bundle, self.base, "127.0.0.1")


DOCKER = r"""
echo "$*" >>"$TRACE"
case "$1 $2" in
  "buildx build")
    for arg in "$@"; do
      case "$arg" in --tag) next=1 ;; type=oci,dest=*) out=${arg#*=oci,dest=} ;;
        *) if [[ ${next:-0} == 1 ]]; then tag="$arg"; next=0; fi ;;
      esac
    done
    jq -n --arg tag "$tag" '{manifests:[{annotations:{"io.containerd.image.name":$tag}}]}' > index.json
    tar -cf "$out" index.json ;;
  "run --rm") [[ -z "${FAIL_SCAN:-}" || "${!#}" != *"$FAIL_SCAN" ]] ;;
  "service inspect")
    char=a
    if [[ -n "${DRIFT:-}" && -d package ]]; then char=c; fi
    echo "127.0.0.1:5000/ploydok-${5#ploydok_}@sha256:$(printf "$char%.0s" {1..64})" ;;
  "image save")
    if [[ "$5" == -o ]]; then touch "$6"; exit; fi
    printf '%s\n' "${@:5}" | jq -Rn --arg id "$(printf 'b%.0s' {1..64})" \
      '[inputs | {RepoTags:[.], Config:("blobs/sha256/" + $id)}]' >manifest.json
    tar -cf - manifest.json ;;
  "buildx create"|"buildx prune"|"buildx rm"|"image inspect"|"image ls"|"image tag"|"image rm"|"image load") ;;
  *) exit 88 ;;
esac
"""

CURL = r"""
if [[ -n "${WRONG_CONFIG:-}" ]]; then echo '{"config":{"digest":"other"}}'; exit; fi
jq -n --arg id "$(printf 'b%.0s' {1..64})" '{config:{digest:("sha256:"+$id)}}'
"""

if __name__ == "__main__":
    unittest.main()
