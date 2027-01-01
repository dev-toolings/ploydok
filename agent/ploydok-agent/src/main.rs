// SPDX-License-Identifier: AGPL-3.0-only
//
// ploydok-agent entry point.
//
// Bootstraps tracing (JSON), connects to Docker, binds a Unix socket or TCP
// listener, and serves the gRPC AgentService with mTLS.
//
// Configuration (env vars):
//   PLOYDOK_AGENT_SOCKET      Path to the Unix socket
//                             (default: /run/ploydok/agent.sock)
//   PLOYDOK_AGENT_ADDR        TCP listen address for Docker-internal mTLS
//                             (example: 0.0.0.0:50051). If set, takes
//                             precedence over PLOYDOK_AGENT_SOCKET.
//   PLOYDOK_AGENT_PKI_DIR     PKI directory for mTLS certs
//                             (default: /var/lib/ploydok/pki)
//   PLOYDOK_AGENT_INSECURE    Set to "1" to disable mTLS (dev/CI only)
//   PLOYDOK_VALIDATOR_CONFIG  Path to a TOML/JSON validator config file
//   PLOYDOK_INSTALL_MODE      Installation mode. "takeover" and "bootstrap-http"
//                             let the Docker cleanup cover the whole host, as
//                             when unset. Any other value limits it to Ploydok.
//   DOCKER_HOST               Override Docker daemon endpoint

use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::sync::Arc;

use tokio::net::{TcpListener, UnixListener};
use tokio::signal::unix::{signal, SignalKind};
use tokio_stream::wrappers::TcpListenerStream;
use tokio_stream::{wrappers::UnixListenerStream, StreamExt};
use tonic::transport::Server;
use tracing::{info, warn};

use ploydok_proto::agent::agent_server::AgentServer;

mod audit;
mod audit_signer;
mod boot_guard;
mod buildkit_profile;
mod host_stats;
mod ingest;
mod pki;
#[allow(clippy::result_large_err)]
mod service;
mod socket_config;
mod validator;

use audit_signer::AuditSigner;
use boot_guard::assert_insecure_safe_from_process_env;
use service::AgentService;
use socket_config::{
    peer_policy_from_env, validate_socket_path, ALLOWED_SOCKET_DIRS, SOCKET_DIR_MODE, SOCKET_MODE,
};
use validator::{StrictValidator, Validator};

const DEFAULT_SOCKET: &str = "/run/ploydok/agent.sock";
const DEFAULT_PKI_DIR: &str = "/var/lib/ploydok/pki";

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    // ── Tracing (JSON) ───────────────────────────────────────────────────────
    tracing_subscriber::fmt()
        .json()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .init();

    // ── Listen target ────────────────────────────────────────────────────────
    let agent_addr = std::env::var("PLOYDOK_AGENT_ADDR").ok();
    let socket_path = if agent_addr.is_some() {
        None
    } else {
        let socket_path =
            std::env::var("PLOYDOK_AGENT_SOCKET").unwrap_or_else(|_| DEFAULT_SOCKET.to_string());
        let socket_path = PathBuf::from(socket_path);
        validate_socket_path(&socket_path, ALLOWED_SOCKET_DIRS)?;
        Some(socket_path)
    };

    // ── Docker client ────────────────────────────────────────────────────────
    let docker = bollard::Docker::connect_with_socket_defaults()?
        .negotiate_version()
        .await?;
    docker.ping().await?;
    info!("connected to Docker daemon");
    buildkit_profile::spawn_reconcile_task(docker.clone());
    service::caddy_runtime::spawn_reconcile_task(docker.clone());

    // ── Validator ────────────────────────────────────────────────────────────
    let validator = StrictValidator::from_env()?;
    info!(
        config = ?validator.config(),
        "StrictValidator actif"
    );
    let validator: Arc<dyn Validator> = Arc::new(validator);

    // ── Audit signer ─────────────────────────────────────────────────────────
    let audit_key_dir: PathBuf = std::env::var("PLOYDOK_AUDIT_KEY_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| {
            // In dev (non-root), default to $HOME/.ploydok-dev/keys
            // In prod (root), default to /var/lib/ploydok/keys
            let is_root = unsafe { libc::geteuid() == 0 };
            if is_root {
                PathBuf::from("/var/lib/ploydok/keys")
            } else {
                let home = std::env::var("HOME").unwrap_or_else(|_| "/root".to_string());
                PathBuf::from(home).join(".ploydok-dev/keys")
            }
        });

    let audit_signer = AuditSigner::bootstrap(&audit_key_dir)?;
    info!(key_dir = %audit_key_dir.display(), "audit signer bootstrapped");

    // ── mTLS ou mode insecure ─────────────────────────────────────────────────
    let insecure = std::env::var("PLOYDOK_AGENT_INSECURE")
        .map(|v| v == "1")
        .unwrap_or(false);

    // Refuse to boot insecure if the env advertises production. The check is
    // not a substitute for proper PKI hygiene but stops at least the obvious
    // accident of pushing `PLOYDOK_AGENT_INSECURE=1` to a prod compose file.
    assert_insecure_safe_from_process_env(insecure)?;

    let host_sampler = host_stats::HostSampler::new();
    Arc::clone(&host_sampler).spawn_poll_task();

    let mut builder = Server::builder();
    if insecure {
        warn!("mTLS disabled (PLOYDOK_AGENT_INSECURE=1). Never use in production.");
    } else {
        let pki_dir =
            std::env::var("PLOYDOK_AGENT_PKI_DIR").unwrap_or_else(|_| DEFAULT_PKI_DIR.to_string());
        let pki = pki::ensure_pki(&pki_dir)?;
        builder = builder.tls_config(
            tonic::transport::ServerTlsConfig::new()
                .identity(tonic::transport::Identity::from_pem(
                    &pki.server_cert_pem,
                    &pki.server_key_pem,
                ))
                .client_ca_root(tonic::transport::Certificate::from_pem(&pki.ca_cert_pem)),
        )?;
    }

    let server = builder.add_service(
        AgentServer::new(AgentService::new(
            docker,
            validator,
            audit_signer,
            host_sampler,
        ))
        .max_decoding_message_size(ingest::MAX_GRPC_DECODE_BYTES),
    );
    // Swarm sends SIGTERM after starting the replacement. Let tonic send
    // GOAWAY and finish in-flight RPCs within Docker's shutdown grace period.
    let mut terminate = signal(SignalKind::terminate())?;
    let shutdown = async move {
        terminate.recv().await;
        info!("draining agent RPCs");
    };

    if let Some(addr) = agent_addr {
        let listener = TcpListener::bind(&addr).await?;
        let stream = TcpListenerStream::new(listener);
        info!(addr = %addr, "ploydok-agent listening");

        server
            .serve_with_incoming_shutdown(stream, shutdown)
            .await?;
    } else if let Some(socket_path) = socket_path {
        let parent = socket_path
            .parent()
            .expect("validate_socket_path guarantees a parent");

        if !parent.exists() {
            std::fs::create_dir_all(parent)?;
            info!(path = %parent.display(), "created socket parent directory");
        }
        if let Err(err) =
            std::fs::set_permissions(parent, std::fs::Permissions::from_mode(SOCKET_DIR_MODE))
        {
            warn!(?err, path = %parent.display(),
                "failed to chmod 0o750 on socket directory");
        }

        let peer = peer_policy_from_env()?;
        if unsafe { libc::geteuid() } == 0 {
            if let Err(err) = std::os::unix::fs::chown(parent, Some(peer.uid), Some(peer.gid)) {
                warn!(?err, path = %parent.display(),
                    "failed to chown socket directory to the allowed peer");
            }
        }

        if socket_path.exists() {
            std::fs::remove_file(&socket_path)?;
            info!(path = %socket_path.display(), "removed stale socket file");
        }

        // Birth the socket as 0o660 so there is no window at 0o666 before chmod.
        // SAFETY: umask() is process-global and not thread-safe. We call it
        // during single-threaded boot before any file-creating task is spawned.
        let prev_umask = unsafe { libc::umask(0o117) };
        let listener = UnixListener::bind(&socket_path)?;
        unsafe {
            libc::umask(prev_umask);
        }
        if let Err(err) =
            std::fs::set_permissions(&socket_path, std::fs::Permissions::from_mode(SOCKET_MODE))
        {
            warn!(?err, socket = %socket_path.display(),
                "failed to chmod 0o660 on socket; allowed clients may fail to connect");
        }
        if unsafe { libc::geteuid() } == 0 {
            if let Err(err) = std::os::unix::fs::chown(&socket_path, Some(peer.uid), Some(peer.gid))
            {
                warn!(?err, socket = %socket_path.display(),
                    "failed to chown socket to the allowed peer");
            }
        }
        let stream = UnixListenerStream::new(listener).filter_map(move |conn| match conn {
            Ok(stream) => match stream.peer_cred() {
                Ok(cred) if peer.allows(cred.uid(), cred.gid()) => Some(Ok(stream)),
                Ok(cred) => {
                    warn!(
                        uid = cred.uid(),
                        gid = cred.gid(),
                        allowed_uid = peer.uid,
                        allowed_gid = peer.gid,
                        "rejected Unix socket peer"
                    );
                    None
                }
                Err(err) => {
                    warn!(?err, "failed to read SO_PEERCRED");
                    None
                }
            },
            Err(err) => Some(Err(err)),
        });
        info!(
            socket = %socket_path.display(),
            peer_uid = peer.uid,
            peer_gid = peer.gid,
            "ploydok-agent listening"
        );

        server
            .serve_with_incoming_shutdown(stream, shutdown)
            .await?;
    }

    Ok(())
}
