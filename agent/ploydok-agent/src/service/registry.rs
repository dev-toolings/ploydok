// SPDX-License-Identifier: AGPL-3.0-only
//! Storage of the local image registry: measurement and garbage collection.

use std::fs::File;
use std::path::Path;

use bollard::query_parameters::ListContainersOptions;
use ploydok_proto::agent::{RegistryGarbageCollectResponse, RegistryUsage};
use tonic::Status;

use super::{bollard_err, exec_capture, is_ploydok_registry_container};

pub(super) const DEFAULT_CONFIG: &str = "/etc/docker/registry/config.yml";

/// Host directory shared with the installer, `<data dir>/agent` on the host.
const LOCK_DIR: &str = "/run/ploydok";
const LOCK_FILE: &str = "registry.lock";

/// `timeout` ends the collection inside the container. A caller that gives up
/// would otherwise release the locks while blobs are still being deleted.
const COLLECT_SECS: u64 = 270;

// `registry garbage-collect` fails on a registry that never received an image.
const COLLECT: &str = r#"set -eo pipefail
root=/var/lib/registry/docker/registry/v2
[ -d "$root/repositories" ] && [ -d "$root/blobs/sha256" ] || { echo "freed_kib 0"; exit 0; }
size() { timeout 8 du -sk "$root/blobs" | cut -f1; }
before=$(size) || before=
timeout 270 registry garbage-collect -m "$0" | sed -n '/eligible for deletion$/p'
after=$(size) || after=
[ -z "$before" ] || [ -z "$after" ] || echo "freed_kib $((before - after))""#;

// The dry run names each blob. `stat %b` counts 512-byte blocks. A blob removed
// in between only lowers the estimate.
const MEASURE: &str = r#"set -eo pipefail
root=/var/lib/registry/docker/registry/v2
[ -d "$root/repositories" ] && [ -d "$root/blobs/sha256" ] || { echo "0 0"; exit 0; }
cd "$root/blobs/sha256"
free=$(timeout 12 registry garbage-collect --dry-run -m "$0" |
  sed -n 's|^blob eligible for deletion: sha256:\(..\)\(.*\)$|\1/\1\2/data|p' |
  { xargs -r stat -c %b 2>/dev/null || true; } |
  awk '{ s += $1 } END { printf "%.0f", s * 512 }')
echo "$(timeout 8 du -sk .. | cut -f1) $free""#;

/// Keeps the installer from publishing images during a collection, and refuses
/// a collection while it publishes. Applications use the API's own gate.
fn lock(dir: &Path) -> Result<Option<File>, Status> {
    // Only a server install has the directory, and an installer to exclude.
    if !dir.is_dir() {
        return Ok(None);
    }
    let file = File::options()
        .create(true)
        .truncate(false)
        .write(true)
        .open(dir.join(LOCK_FILE))
        .map_err(|e| Status::internal(format!("registry lock: {e}")))?;
    match file.try_lock() {
        Ok(()) => Ok(Some(file)),
        Err(std::fs::TryLockError::WouldBlock) => Err(Status::aborted(
            "the registry is receiving the images of a Ploydok upgrade",
        )),
        Err(std::fs::TryLockError::Error(e)) => {
            Err(Status::internal(format!("registry lock: {e}")))
        }
    }
}

async fn container(docker: &bollard::Docker) -> Result<String, Status> {
    docker
        .list_containers(Some(ListContainersOptions {
            all: false,
            ..Default::default()
        }))
        .await
        .map_err(|e| bollard_err("list registry containers", e))?
        .into_iter()
        .find(is_ploydok_registry_container)
        .and_then(|container| container.id)
        .ok_or_else(|| Status::not_found("running registry:2 container not found"))
}

async fn run(
    docker: &bollard::Docker,
    id: &str,
    script: &str,
    config: &str,
    timeout_secs: u64,
) -> Result<String, Status> {
    let (output, exit_code) = exec_capture(
        docker,
        id,
        vec!["sh", "-c", script, config],
        Some(timeout_secs),
    )
    .await?;
    let output = String::from_utf8_lossy(&output).into_owned();
    if exit_code != 0 {
        return Err(Status::internal(format!(
            "registry garbage-collect exited {exit_code}: {output}"
        )));
    }
    Ok(output)
}

/// Returns the container it ran in, for the audit log.
pub(super) async fn garbage_collect(
    docker: &bollard::Docker,
    config: &str,
) -> Result<(String, RegistryGarbageCollectResponse), Status> {
    let id = container(docker).await?;
    let locked = lock(Path::new(LOCK_DIR))?;
    let docker = docker.clone();
    let config = config.to_string();
    // A cancelled request must not release the lock before the command ends.
    tokio::spawn(async move {
        let _locked = locked;
        let output = run(&docker, &id, COLLECT, &config, COLLECT_SECS + 20).await?;
        let freed_bytes = parse_freed(&output);
        Ok((
            id,
            RegistryGarbageCollectResponse {
                output,
                freed_bytes,
            },
        ))
    })
    .await
    .map_err(|e| Status::internal(format!("registry garbage-collect: {e}")))?
}

pub(super) async fn usage(docker: &bollard::Docker) -> Result<RegistryUsage, Status> {
    let id = container(docker).await?;
    let output = run(docker, &id, MEASURE, DEFAULT_CONFIG, 22).await?;
    parse_usage(&output)
        .ok_or_else(|| Status::internal(format!("unexpected registry measurement: {output}")))
}

fn parse_freed(output: &str) -> Option<i64> {
    let kib: i64 = output
        .lines()
        .find_map(|line| line.strip_prefix("freed_kib "))?
        .trim()
        .parse()
        .ok()?;
    Some(kib.max(0) * 1024)
}

fn parse_usage(output: &str) -> Option<RegistryUsage> {
    let mut fields = output.split_whitespace().map(str::parse::<i64>);
    let total_bytes = fields.next()?.ok()? * 1024;
    let reclaimable_bytes = fields.next()?.ok()?.min(total_bytes);
    Some(RegistryUsage {
        total_bytes,
        reclaimable_bytes,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_what_the_scripts_print() {
        assert_eq!(
            parse_freed(
                "1 blobs marked, 2 blobs and 0 manifests eligible for deletion\nfreed_kib 3\n"
            ),
            Some(3072)
        );
        // The registry can receive a blob while it is measured.
        assert_eq!(parse_freed("freed_kib -4\n"), Some(0));
        assert_eq!(parse_freed("nothing\n"), None);
        let usage = parse_usage("10 4096\n").expect("usage");
        assert_eq!((usage.total_bytes, usage.reclaimable_bytes), (10_240, 4096));
        assert!(parse_usage("10\n").is_none());
    }

    #[test]
    fn the_lock_excludes_the_installer() {
        let dir =
            std::env::temp_dir().join(format!("ploydok-registry-lock-{}", std::process::id()));
        assert!(lock(&dir).expect("no server install").is_none());
        std::fs::create_dir_all(&dir).expect("lock dir");
        let held = lock(&dir).expect("free lock");
        assert!(held.is_some());
        assert_eq!(
            lock(&dir).expect_err("already held").code(),
            tonic::Code::Aborted
        );
        drop(held);
        // A child process forked by another test shares the descriptor until it
        // executes its program.
        let released = (0..100).any(|_| {
            std::thread::sleep(std::time::Duration::from_millis(10));
            lock(&dir).is_ok()
        });
        assert!(released);
        std::fs::remove_dir_all(&dir).expect("cleanup");
    }

    #[test]
    fn the_command_ends_before_the_caller_gives_up() {
        assert!(COLLECT.contains(&format!("timeout {COLLECT_SECS} registry")));
        // Two size measurements of 8 seconds fit in the margin of `run`.
        assert_eq!(COLLECT.matches("timeout 8 du").count(), 1);
    }

    /// Runs the real scripts in the image production uses.
    #[tokio::test]
    #[ignore = "needs Docker and the registry:2 image"]
    async fn frees_what_it_measured() {
        let cli = |args: &[&str]| {
            let output = std::process::Command::new("docker")
                .args(args)
                .output()
                .expect("docker");
            assert!(output.status.success(), "{output:?}");
            String::from_utf8_lossy(&output.stdout).trim().to_string()
        };
        let docker = bollard::Docker::connect_with_socket_defaults().expect("socket");
        let id = cli(&["run", "--rm", "-d", "--network", "none", "registry:2"]);
        let empty = run(&docker, &id, MEASURE, DEFAULT_CONFIG, 30).await;
        let empty_collect = run(&docker, &id, COLLECT, DEFAULT_CONFIG, 30).await;
        let digest = "ab".repeat(32);
        cli(&[
            "exec",
            &id,
            "sh",
            "-c",
            &format!(
                "cd /var/lib/registry && mkdir -p docker/registry/v2/repositories/app-x/_manifests/revisions \
                 docker/registry/v2/blobs/sha256/ab/{digest} && \
                 dd if=/dev/zero of=docker/registry/v2/blobs/sha256/ab/{digest}/data bs=1M count=4 2>/dev/null"
            ),
        ]);
        let before = run(&docker, &id, MEASURE, DEFAULT_CONFIG, 30).await;
        let collected = run(&docker, &id, COLLECT, DEFAULT_CONFIG, 30).await;
        let after = run(&docker, &id, MEASURE, DEFAULT_CONFIG, 30).await;
        cli(&["stop", "-t", "0", &id]);

        assert_eq!(
            parse_usage(&empty.expect("empty"))
                .expect("usage")
                .total_bytes,
            0
        );
        assert_eq!(
            parse_freed(&empty_collect.expect("empty collection")),
            Some(0)
        );
        let before = parse_usage(&before.expect("before")).expect("usage");
        assert_eq!(before.reclaimable_bytes, 4 << 20);
        let freed = parse_freed(&collected.expect("collection")).expect("freed");
        assert!(freed >= 4 << 20, "{freed}");
        let after = parse_usage(&after.expect("after")).expect("usage");
        assert_eq!(after.reclaimable_bytes, 0);
    }
}
