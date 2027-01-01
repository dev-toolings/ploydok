// SPDX-License-Identifier: AGPL-3.0-only
//
// Pure helpers for the agent's Unix socket bootstrap. Extracted from `main.rs`
// so the path-validation logic can be unit-tested without spinning up the
// gRPC server.

use std::path::{Component, Path};

/// Directories the agent's Unix socket is allowed to live directly under.
///
/// Prevents a hostile or misconfigured `PLOYDOK_AGENT_SOCKET` from pointing
/// the subsequent `remove_file()` / `bind()` / `chmod()` chain at a sensitive
/// host path. The agent runs as root inside its container, so anything is
/// reachable from the socket parent otherwise.
pub const ALLOWED_SOCKET_DIRS: &[&str] = &["/run/ploydok", "/tmp/ploydok", "/var/run/ploydok"];

/// Validate a socket path without canonicalizing — the file may not exist yet.
///
/// Returns an error when:
/// - the path is empty,
/// - the path contains any `..` component (closes the obvious path-traversal
///   vector through `PLOYDOK_AGENT_SOCKET`),
/// - the path has no parent (e.g. `/`),
/// - the parent is not exactly one of `allowed_dirs`.
///
/// Pass [`ALLOWED_SOCKET_DIRS`] in production. Tests can inject a tempdir.
pub fn validate_socket_path(path: &Path, allowed_dirs: &[&str]) -> anyhow::Result<()> {
    if path.as_os_str().is_empty() {
        anyhow::bail!("PLOYDOK_AGENT_SOCKET must not be empty");
    }
    if path.components().any(|c| matches!(c, Component::ParentDir)) {
        anyhow::bail!(
            "PLOYDOK_AGENT_SOCKET={} must not contain `..`",
            path.display()
        );
    }
    let parent = path.parent().ok_or_else(|| {
        anyhow::anyhow!(
            "PLOYDOK_AGENT_SOCKET={} has no parent directory",
            path.display()
        )
    })?;
    if !allowed_dirs
        .iter()
        .any(|allowed| parent == Path::new(allowed))
    {
        anyhow::bail!(
            "PLOYDOK_AGENT_SOCKET={} must live directly under one of {:?}",
            path.display(),
            allowed_dirs
        );
    }
    Ok(())
}

/// Directory that holds the Unix socket. Group members may traverse; others may not.
pub const SOCKET_DIR_MODE: u32 = 0o750;
/// Unix socket mode. Owner and group may connect; world may not.
pub const SOCKET_MODE: u32 = 0o660;

/// UID/GID accepted by the Unix-socket `SO_PEERCRED` check.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PeerPolicy {
    pub uid: u32,
    pub gid: u32,
}

impl PeerPolicy {
    /// A peer is allowed when its UID or GID matches the configured identity.
    pub fn allows(self, uid: u32, gid: u32) -> bool {
        uid == self.uid || gid == self.gid
    }
}

fn parse_id(raw: &str, key: &str) -> anyhow::Result<u32> {
    raw.trim()
        .parse::<u32>()
        .map_err(|_| anyhow::anyhow!("{key}={raw} is not a numeric id"))
}

/// Resolve the allowed peer from `PLOYDOK_AGENT_PEER_UID` / `_GID`, falling
/// back to the agent process credentials (native `make dev-agent` and CI).
pub fn peer_policy_from_env() -> anyhow::Result<PeerPolicy> {
    peer_policy_from(
        std::env::var("PLOYDOK_AGENT_PEER_UID").ok().as_deref(),
        std::env::var("PLOYDOK_AGENT_PEER_GID").ok().as_deref(),
        unsafe { libc::geteuid() },
        unsafe { libc::getegid() },
    )
}

pub fn peer_policy_from(
    uid_env: Option<&str>,
    gid_env: Option<&str>,
    fallback_uid: u32,
    fallback_gid: u32,
) -> anyhow::Result<PeerPolicy> {
    let uid = match uid_env.map(str::trim).filter(|v| !v.is_empty()) {
        Some(raw) => parse_id(raw, "PLOYDOK_AGENT_PEER_UID")?,
        None => fallback_uid,
    };
    let gid = match gid_env.map(str::trim).filter(|v| !v.is_empty()) {
        Some(raw) => parse_id(raw, "PLOYDOK_AGENT_PEER_GID")?,
        None => fallback_gid,
    };
    Ok(PeerPolicy { uid, gid })
}
