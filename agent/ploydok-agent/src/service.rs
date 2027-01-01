// SPDX-License-Identifier: AGPL-3.0-only
//
// AgentService — tonic gRPC service backed by bollard.
//
// SECURITY MODEL
// --------------
// The agent enforces three things at this layer:
//   1. **Shape validation** via `validator::Validator` (image registries,
//      volume prefixes, container/network name patterns, exec cmd[0] whitelist)
//      plus a Docker label check before destructive container operations.
//   2. **mTLS authentication** of the calling process when
//      `PLOYDOK_AGENT_INSECURE != "1"` (see `main.rs` and `pki.rs`).
//   3. **Audit logging** of each RPC entry/exit with the mTLS CN
//      (`audit_with_client(...)` from request-driven sites).
//
// What the agent does **NOT** do — and why this matters at every call site:
//   - **No tenant ownership check.** The agent verifies that a target container
//     carries `ploydok.kind`, but not which user owns it. It trusts
//     that the API has performed that check before forwarding the RPC.
//     Callers exposing the agent socket to less-trusted clients must layer
//     their own authorisation in front.
//   - **No certificate revocation.** A compromised client cert remains valid
//     until the PKI is rotated (`pki::ensure_pki` regenerates everything when
//     the dir is wiped — see runbook).
//   - **`exec cmd[1..]` is not sanitised.** The validator only whitelists
//     `cmd[0]` (shell); arbitrary shell scripts can be passed via `cmd[1..]`.
//     The API must not let untrusted input flow into exec arguments.
//
// Extension points for task 2.3:
//   - Replace `PermissiveValidator` with `StrictValidator` when constructing `AgentService`.
//   - `audit()` calls are already in place; redirect them to DB in 2.4.
//   - All bollard errors are wrapped via `bollard_err` → single place to enrich errors.

use std::collections::HashMap;
use std::sync::Arc;

use bollard::auth::DockerCredentials;
use bollard::exec::{CreateExecOptions, ResizeExecOptions, StartExecOptions, StartExecResults};
use bollard::models::{
    ContainerCreateBody, EndpointSettings, HealthConfig, HostConfig, HostConfigLogConfig, Limit,
    Mount, MountTypeEnum, NetworkAttachmentConfig, NetworkingConfig, PortBinding, PushImageInfo,
    RestartPolicy, RestartPolicyNameEnum, ServiceSpec, ServiceSpecMode, ServiceSpecModeReplicated,
    ServiceSpecRollbackConfig, ServiceSpecRollbackConfigFailureActionEnum,
    ServiceSpecRollbackConfigOrderEnum, ServiceSpecUpdateConfig,
    ServiceSpecUpdateConfigFailureActionEnum, ServiceSpecUpdateConfigOrderEnum, TaskSpec,
    TaskSpecContainerSpec, TaskSpecLogDriver, TaskSpecResources,
};
use bollard::query_parameters::{
    BuildImageOptions, CreateContainerOptions, CreateImageOptions, DownloadFromContainerOptions,
    InspectServiceOptions, ListImagesOptions, LogsOptions, PruneImagesOptions, PushImageOptions,
    RemoveContainerOptions, RemoveImageOptions, StatsOptions, StopContainerOptions,
    UpdateServiceOptions,
};
use futures::StreamExt;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream;
use tokio::sync::mpsc;
use tokio::time::{Duration, Instant};
use tokio_stream::wrappers::ReceiverStream;
use tonic::{Request, Response, Status};

use ploydok_proto::agent::{
    agent_server::Agent, exec_frame, restore_chunk, AppPurgeRequest, AppPurgeResponse,
    BuildCachePruneRequest, BuildCachePruneResponse, BuildProgress, CleanupInventory,
    ContainerCreateRequest, ContainerCreateResponse, ContainerLogsRequest, ContainerRemoveRequest,
    ContainerRemoveResponse, ContainerStartRequest, ContainerStartResponse, ContainerStatsRequest,
    ContainerStopRequest, ContainerStopResponse, DiskUsageCategory, DiskUsageConsumer,
    DockerCleanupRequest, DockerCleanupResponse, DockerCleanupSelectedRequest,
    DockerCleanupSelectedResponse, DumpChunk, DumpRequest, ExecFrame, GetAuditPubkeyRequest,
    GetAuditPubkeyResponse, HostStatsRequest, HostStatsResponse, ImageBuildRequest, ImageDfRequest,
    ImageDfResponse, ImagePruneRequest, ImagePruneResponse, ImagePullRequest, ImagePushRequest,
    ImagePushResponse, ImageRemoveRequest, ImageRemoveResponse, InspectContainerHealthRequest,
    InspectContainerHealthResponse, ListContainerFilesRequest, ListContainerFilesResponse,
    ListContainersRequest, ListContainersResponse, ListServiceTasksRequest,
    ListServiceTasksResponse, LogLine, NetworkConnectRequest, NetworkConnectResponse,
    NetworkCreateRequest, NetworkCreateResponse, NetworkDisconnectRequest,
    NetworkDisconnectResponse, NetworkRemoveRequest, NetworkRemoveResponse, PingContainerRequest,
    PingContainerResponse, PullProgress, ReadContainerFileRequest, ReadContainerFileResponse,
    RegistryGarbageCollectRequest, RegistryGarbageCollectResponse, RegistryImageDigestRequest,
    RegistryImageDigestResponse, RestoreChunk, RestoreResult, ServiceCreateRequest,
    ServiceCreateResponse, ServicePurgeRequest, ServicePurgeResponse, ServiceRemoveRequest,
    ServiceRemoveResponse, ServiceRollbackRequest, ServiceRollbackResponse, ServiceScaleRequest,
    ServiceScaleResponse, ServiceUpdateImageRequest, ServiceUpdateImageResponse,
    SignAuditEntryRequest, SignAuditEntryResponse, StatsFrame, StorageUsage,
    SwarmEnsureSingleNodeRequest, SwarmEnsureSingleNodeResponse, SwarmInfoRequest,
    SwarmInfoResponse, SwarmServiceSpec, SwarmTaskSnapshot,
};

use crate::audit::{audit, audit_with_client, client_identity_from_request};
use crate::audit_signer::AuditSigner;
use crate::validator::{
    validate_image_repository_remove, validate_workload_network_name, Validator,
};

// Include monitor.rs as a submodule. This is the single canonical declaration
// of the monitor module; lib.rs re-exports it via `pub use service::monitor`.
// The binary (main.rs) does not need a separate `mod monitor;` declaration.
#[path = "monitor.rs"]
pub mod monitor;
use monitor::Monitor;

pub mod caddy_runtime;
mod cleanup;
use cleanup::CleanupScope;
mod compose_runtime;
mod container_files;
mod db_transfer;
mod hook_entrypoint;
pub mod http_probe;
pub mod ingress_network;
mod purge;
mod registry;
mod stack_network;
mod storage;

async fn resolve_and_validate_workload_network(
    docker: &bollard::Docker,
    network_id_or_name: &str,
) -> Result<(), Status> {
    let network = docker
        .inspect_network(network_id_or_name, None)
        .await
        .map_err(|e| bollard_err("inspect_network", e))?;
    let resolved_name = network.name.ok_or_else(|| {
        Status::permission_denied("network_scope: Docker returned a network without a name")
    })?;
    validate_workload_network_name(&resolved_name).map_err(|e| *e)
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

/// Map a bollard error to a tonic `Status` and log it.
///
/// Docker returns HTTP status codes via `DockerResponseServerError` — map them
/// to the appropriate gRPC status so clients can react idempotently:
///   - 404 → `NotFound` (remove a container that's already gone, etc.)
///   - 409 → `AlreadyExists` (create_network when it already exists, etc.)
///
/// Everything else falls back to `Internal`.
/// Validate that the first frame received on the `ContainerExec` bidi stream
/// carries an `ExecStart` payload — anything else is a protocol violation
/// from the client. Extracted so the state-machine entry can be unit-tested
/// without a live Docker connection.
#[allow(clippy::result_large_err)] // Status is the canonical error type at this boundary; boxing would force unboxing at every call site.
pub fn validate_first_exec_frame(
    frame: ExecFrame,
) -> Result<ploydok_proto::agent::ExecStart, Status> {
    match frame.payload {
        Some(exec_frame::Payload::Start(s)) => Ok(s),
        _ => Err(Status::invalid_argument("first frame must be ExecStart")),
    }
}

pub fn bollard_err(context: &str, err: bollard::errors::Error) -> Status {
    if let bollard::errors::Error::DockerResponseServerError {
        status_code,
        ref message,
    } = err
    {
        let detail = format!("{context}: {message}");
        match status_code {
            404 => {
                tracing::debug!(
                    context = context,
                    status = status_code,
                    "docker 404 → NotFound"
                );
                return Status::not_found(detail);
            }
            409 => {
                tracing::debug!(
                    context = context,
                    status = status_code,
                    "docker 409 → AlreadyExists"
                );
                return Status::already_exists(detail);
            }
            _ => {}
        }
    }
    tracing::error!(context = context, error = %err, "bollard error");
    Status::internal(format!("{context}: {err}"))
}

/// Convert a proto restart policy string to bollard's enum.
fn restart_policy_name(s: &str) -> RestartPolicyNameEnum {
    match s {
        "always" => RestartPolicyNameEnum::ALWAYS,
        "unless-stopped" => RestartPolicyNameEnum::UNLESS_STOPPED,
        "on-failure" => RestartPolicyNameEnum::ON_FAILURE,
        "no" => RestartPolicyNameEnum::NO,
        _ => RestartPolicyNameEnum::EMPTY,
    }
}

fn healthcheck_nanos(seconds: i64) -> Option<i64> {
    if seconds <= 0 {
        None
    } else {
        Some(seconds.saturating_mul(1_000_000_000))
    }
}

fn service_version(version: Option<bollard::models::ObjectVersion>) -> Result<i32, Status> {
    let index = version
        .and_then(|v| v.index)
        .ok_or_else(|| Status::internal("Docker service version missing"))?;
    i32::try_from(index).map_err(|_| Status::out_of_range("Docker service version out of range"))
}

/// Keep the active pull credentials when changing a service in place.
/// A newly created Swarm service has no previous spec until its first update.
pub(crate) fn current_spec_update(version: i32) -> UpdateServiceOptions {
    UpdateServiceOptions {
        version,
        registry_auth_from: "spec".into(),
        rollback: None,
    }
}

fn swarm_update_order(value: &str) -> ServiceSpecUpdateConfigOrderEnum {
    match value {
        "stop-first" => ServiceSpecUpdateConfigOrderEnum::STOP_FIRST,
        _ => ServiceSpecUpdateConfigOrderEnum::START_FIRST,
    }
}

fn swarm_rollback_order(value: &str) -> ServiceSpecRollbackConfigOrderEnum {
    match value {
        "stop-first" => ServiceSpecRollbackConfigOrderEnum::STOP_FIRST,
        _ => ServiceSpecRollbackConfigOrderEnum::START_FIRST,
    }
}

fn swarm_failure_action(value: &str) -> ServiceSpecUpdateConfigFailureActionEnum {
    match value {
        "pause" => ServiceSpecUpdateConfigFailureActionEnum::PAUSE,
        "continue" => ServiceSpecUpdateConfigFailureActionEnum::CONTINUE,
        _ => ServiceSpecUpdateConfigFailureActionEnum::ROLLBACK,
    }
}

fn swarm_rollback_failure_action(value: &str) -> ServiceSpecRollbackConfigFailureActionEnum {
    match value {
        "continue" => ServiceSpecRollbackConfigFailureActionEnum::CONTINUE,
        _ => ServiceSpecRollbackConfigFailureActionEnum::PAUSE,
    }
}

fn swarm_healthcheck(
    hc: Option<&ploydok_proto::agent::SwarmServiceHealthcheck>,
) -> Option<HealthConfig> {
    hc.map(|hc| HealthConfig {
        test: if hc.test.is_empty() {
            None
        } else {
            Some(http_probe::docker_test(&hc.test))
        },
        interval: healthcheck_nanos(hc.interval_seconds),
        timeout: healthcheck_nanos(hc.timeout_seconds),
        retries: if hc.retries == 0 {
            None
        } else {
            Some(hc.retries as i64)
        },
        start_period: healthcheck_nanos(hc.start_period_seconds),
        start_interval: None,
    })
}

// Docker keeps every log line of a container until it is removed. Name the
// driver too: these options are refused by some of the others.
const LOG_DRIVER: &str = "json-file";

fn log_rotation() -> HashMap<String, String> {
    HashMap::from([
        ("max-size".to_string(), "10m".to_string()),
        ("max-file".to_string(), "3".to_string()),
    ])
}

fn container_log_config() -> HostConfigLogConfig {
    HostConfigLogConfig {
        typ: Some(LOG_DRIVER.to_string()),
        config: Some(log_rotation()),
    }
}

// A runtime at PID 1 can ignore Docker's normal stop signal. Leave Compose
// workloads and infrastructure containers in control of their own init.
fn app_init(labels: &HashMap<String, String>) -> Option<bool> {
    (labels.get("ploydok.kind").is_some_and(|kind| kind == "app")
        && !labels.contains_key(crate::validator::MARKETPLACE_VOLUME_ROOT_LABEL))
    .then_some(true)
}

async fn prepare_service_storage(
    docker: &bollard::Docker,
    spec: &SwarmServiceSpec,
) -> Result<(), Status> {
    let binds: Vec<compose_runtime::Bind> = spec
        .mounts
        .iter()
        .map(|m| (m.host_path.as_str(), m.container_path.as_str()))
        .collect();
    let Some(runtime) = &spec.compose else {
        if app_init(&spec.labels).is_none() {
            return Ok(());
        }
        return compose_runtime::prepare_app_volumes(docker, &spec.image, &binds).await;
    };
    compose_runtime::prepare_storage(docker, &spec.image, &spec.labels, &binds, runtime).await
}

fn build_swarm_service_spec(req: &SwarmServiceSpec) -> ServiceSpec {
    let mut spec = swarm_service_spec(req);
    if let (Some(runtime), Some(container)) = (
        &req.compose,
        spec.task_template
            .as_mut()
            .and_then(|task| task.container_spec.as_mut()),
    ) {
        compose_runtime::apply_service(container, runtime);
    }
    if let (Some(network), Some(task)) = (
        stack_network::attachment(req.compose.as_ref()),
        spec.task_template.as_mut(),
    ) {
        task.networks.get_or_insert_with(Vec::new).push(network);
    }
    spec
}

fn swarm_service_spec(req: &SwarmServiceSpec) -> ServiceSpec {
    let env: Vec<String> = req.env.iter().map(|(k, v)| format!("{k}={v}")).collect();
    let mounts = req
        .mounts
        .iter()
        .map(|mount| Mount {
            target: Some(mount.container_path.clone()),
            source: Some(mount.host_path.clone()),
            typ: Some(MountTypeEnum::BIND),
            read_only: Some(mount.read_only),
            ..Default::default()
        })
        .collect::<Vec<_>>();

    let limits = req.resource_limits.as_ref().and_then(|r| {
        let limit = Limit {
            nano_cpus: if r.cpu > 0.0 {
                Some((r.cpu * 1_000_000_000.0) as i64)
            } else {
                None
            },
            memory_bytes: if r.memory_bytes > 0 {
                Some(r.memory_bytes)
            } else {
                None
            },
            pids: if r.pids_limit > 0 {
                Some(r.pids_limit)
            } else {
                None
            },
        };
        if limit.nano_cpus.is_none() && limit.memory_bytes.is_none() && limit.pids.is_none() {
            None
        } else {
            Some(TaskSpecResources {
                limits: Some(limit),
                ..Default::default()
            })
        }
    });

    let networks = req
        .networks
        .iter()
        .map(|network| NetworkAttachmentConfig {
            target: Some(network.clone()),
            aliases: Some(vec![req.name.clone()]),
            ..Default::default()
        })
        .collect::<Vec<_>>();

    ServiceSpec {
        name: Some(req.name.clone()),
        labels: if req.labels.is_empty() {
            None
        } else {
            Some(req.labels.clone())
        },
        mode: Some(ServiceSpecMode {
            replicated: Some(ServiceSpecModeReplicated {
                replicas: Some(req.replicas.max(1) as i64),
            }),
            ..Default::default()
        }),
        task_template: Some(TaskSpec {
            container_spec: Some(TaskSpecContainerSpec {
                image: Some(req.image.clone()),
                init: app_init(&req.labels),
                labels: if req.labels.is_empty() {
                    None
                } else {
                    Some(req.labels.clone())
                },
                env: if env.is_empty() { None } else { Some(env) },
                command: if req.command.is_empty() {
                    None
                } else {
                    Some(req.command.clone())
                },
                user: if req.user.is_empty() {
                    None
                } else {
                    Some(req.user.clone())
                },
                mounts: if mounts.is_empty() {
                    None
                } else {
                    Some(mounts)
                },
                stop_grace_period: healthcheck_nanos(req.stop_grace_period_seconds as i64),
                health_check: swarm_healthcheck(req.healthcheck.as_ref()),
                ..Default::default()
            }),
            resources: limits,
            log_driver: Some(TaskSpecLogDriver {
                name: Some(LOG_DRIVER.to_string()),
                options: Some(log_rotation()),
            }),
            restart_policy: Some(bollard::models::TaskSpecRestartPolicy {
                condition: Some(match req.restart_condition.as_str() {
                    "none" => bollard::models::TaskSpecRestartPolicyConditionEnum::NONE,
                    "on-failure" => bollard::models::TaskSpecRestartPolicyConditionEnum::ON_FAILURE,
                    _ => bollard::models::TaskSpecRestartPolicyConditionEnum::ANY,
                }),
                ..Default::default()
            }),
            networks: if networks.is_empty() {
                None
            } else {
                Some(networks)
            },
            ..Default::default()
        }),
        update_config: Some(ServiceSpecUpdateConfig {
            parallelism: Some(req.update_parallelism.max(1) as i64),
            delay: healthcheck_nanos(req.update_delay_seconds as i64),
            monitor: healthcheck_nanos(req.update_monitor_seconds as i64),
            failure_action: Some(swarm_failure_action(&req.failure_action)),
            order: Some(swarm_update_order(&req.update_order)),
            max_failure_ratio: Some(0.0),
        }),
        rollback_config: Some(ServiceSpecRollbackConfig {
            parallelism: Some(1),
            delay: healthcheck_nanos(req.update_delay_seconds as i64),
            monitor: healthcheck_nanos(req.update_monitor_seconds as i64),
            failure_action: Some(swarm_rollback_failure_action(&req.failure_action)),
            order: Some(swarm_rollback_order(&req.update_order)),
            max_failure_ratio: Some(0.0),
        }),
        ..Default::default()
    }
}

fn registry_credentials(
    auth: Option<&ploydok_proto::agent::RegistryAuth>,
) -> Option<DockerCredentials> {
    auth.and_then(|auth| {
        if auth.username.is_empty() && auth.password.is_empty() {
            None
        } else {
            Some(DockerCredentials {
                username: Some(auth.username.clone()),
                password: Some(auth.password.clone()),
                ..Default::default()
            })
        }
    })
}

fn repository_image_references(
    repository: &str,
    references: impl Iterator<Item = String>,
) -> Vec<String> {
    let mut references: Vec<_> = references
        .filter(|reference| {
            reference
                .strip_prefix(repository)
                .is_some_and(|suffix| suffix.starts_with(':') || suffix.starts_with('@'))
        })
        .collect();
    references.sort();
    references.dedup();
    references
}

fn split_image_tag(image: &str) -> (&str, &str) {
    let slash = image.rfind('/');
    match image
        .rfind(':')
        .filter(|colon| slash.is_none_or(|slash| *colon > slash))
    {
        Some(colon) => (&image[..colon], &image[colon + 1..]),
        None => (image, "latest"),
    }
}

fn validate_push_frame(info: PushImageInfo) -> Result<(), Status> {
    if let Some(error) = info
        .error_detail
        .and_then(|detail| detail.message)
        .filter(|error| !error.trim().is_empty())
    {
        return Err(Status::internal(format!("push_image: {error}")));
    }
    Ok(())
}

fn validate_distribution_digest(reference: &str, digest: Option<String>) -> Result<String, Status> {
    let digest = digest.ok_or_else(|| {
        Status::internal(format!(
            "distribution inspect returned no digest for exact reference {reference}"
        ))
    })?;
    let hash = digest.strip_prefix("sha256:").ok_or_else(|| {
        Status::internal(format!(
            "distribution inspect returned an unsupported digest for {reference}"
        ))
    })?;
    if hash.len() != 64 || !hash.chars().all(|character| character.is_ascii_hexdigit()) {
        return Err(Status::internal(format!(
            "distribution inspect returned an invalid digest for {reference}"
        )));
    }
    Ok(format!("sha256:{}", hash.to_ascii_lowercase()))
}

fn is_ploydok_registry_container(container: &bollard::models::ContainerSummary) -> bool {
    let image_matches = container
        .image
        .as_deref()
        .is_some_and(|image| image == "registry:2" || image.starts_with("registry:2@sha256:"));
    if !image_matches {
        return false;
    }
    let Some(labels) = container.labels.as_ref() else {
        return false;
    };
    labels
        .get("ploydok.component")
        .is_some_and(|value| value == "registry")
        || labels
            .get("ploydok.service")
            .is_some_and(|value| value == "registry")
        || (labels
            .get("com.docker.compose.project")
            .is_some_and(|value| value == "ploydok")
            && labels
                .get("com.docker.compose.service")
                .is_some_and(|value| value == "registry"))
        || labels
            .get("com.docker.swarm.service.name")
            .is_some_and(|value| value == "ploydok_registry")
}

fn percent_encode_query(value: &str) -> String {
    value
        .bytes()
        .map(|byte| match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                (byte as char).to_string()
            }
            _ => format!("%{byte:02X}"),
        })
        .collect()
}

fn reject_unsupported_swarm_topology(info: &SwarmInfoResponse) -> Result<(), Status> {
    if info.local_node_state == "active" && info.control_available && info.nodes != 1 {
        let detected = if info.nodes == 0 {
            "an unverifiable topology".to_string()
        } else {
            info.nodes.to_string()
        };
        return Err(Status::failed_precondition(format!(
            "Ploydok currently supports exactly one Swarm node; detected {detected}"
        )));
    }
    Ok(())
}

fn validate_swarm_task_inspection_topology(info: &SwarmInfoResponse) -> Result<(), Status> {
    if info.local_node_state == "active" && info.control_available && info.nodes == 1 {
        return Ok(());
    }
    Err(Status::failed_precondition(format!(
        "Cannot inspect Swarm dependency tasks cluster-wide: requires an active single-node manager (state={}, control_available={}, nodes={})",
        info.local_node_state, info.control_available, info.nodes
    )))
}

fn swarm_info_response(info: bollard::models::SystemInfo) -> SwarmInfoResponse {
    let swarm = info.swarm;
    SwarmInfoResponse {
        local_node_state: swarm
            .as_ref()
            .and_then(|s| s.local_node_state)
            .map(|s| s.to_string())
            .unwrap_or_else(|| "unknown".to_string()),
        control_available: swarm
            .as_ref()
            .and_then(|s| s.control_available)
            .unwrap_or(false),
        node_id: swarm
            .as_ref()
            .and_then(|s| s.node_id.clone())
            .unwrap_or_default(),
        node_addr: swarm
            .as_ref()
            .and_then(|s| s.node_addr.clone())
            .unwrap_or_default(),
        nodes: swarm.as_ref().and_then(|s| s.nodes).unwrap_or(0),
        managers: swarm.as_ref().and_then(|s| s.managers).unwrap_or(0),
        error: swarm
            .as_ref()
            .and_then(|s| s.error.clone())
            .unwrap_or_default(),
    }
}

// Compare raw Docker JSON: Bollard 0.17 decodes HealthCheck, while Docker
// returns Healthcheck. Typed decoding would silently discard that field.
fn task_matches_service_spec(
    task: &serde_json::Value,
    template: Option<&serde_json::Value>,
) -> bool {
    let Some(template) = template.filter(|value| value.is_object()) else {
        return false;
    };
    let Some(spec) = task.get("Spec").filter(|value| value.is_object()) else {
        return false;
    };
    let normalize = |value: &serde_json::Value| {
        let mut value = value.clone();
        // Docker materializes the service's default Runtime but can omit it
        // from Task.Spec. Preserve every non-default runtime and all other fields.
        if value
            .get("Runtime")
            .and_then(serde_json::Value::as_str)
            .is_none_or(|runtime| runtime.is_empty() || runtime == "container")
        {
            if let Some(object) = value.as_object_mut() {
                object.remove("Runtime");
            }
        }
        value
    };
    normalize(template) == normalize(spec)
}

// A healthy process can still be absent from Swarm DNS and the service VIP.
// Only the app runner owns this single-overlay service layout.
fn app_overlay_target(service: &serde_json::Value) -> Option<&str> {
    let spec = &service["Spec"];
    if spec["Labels"]["ploydok.kind"] != "app" || spec["Labels"]["ploydok.runtime"] != "swarm" {
        return None;
    }
    let [network] = spec["TaskTemplate"]["Networks"].as_array()?.as_slice() else {
        return None;
    };
    network["Target"]
        .as_str()
        .filter(|id| !id.is_empty() && id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-'))
}

fn app_service_binding(
    network: &serde_json::Value,
    service_name: &str,
    container_id: &str,
) -> &'static str {
    let endpoint = network["Containers"][container_id]["EndpointID"].as_str();
    let Some(endpoint) = endpoint.filter(|id| !id.is_empty()) else {
        return "pending";
    };
    // Missing inspection data is not evidence that a task needs replacing.
    let Some(services) = network["Services"].as_object() else {
        return "pending";
    };
    let Some(service) = services.get(service_name) else {
        return "missing";
    };
    let Some(tasks) = service["Tasks"].as_array() else {
        return "pending";
    };
    if tasks.iter().any(|task| task["EndpointID"] == endpoint) {
        "ready"
    } else if tasks.iter().all(|task| task["EndpointID"].is_string()) {
        "missing"
    } else {
        "pending"
    }
}

async fn docker_swarm_json(request: reqwest::RequestBuilder) -> Result<serde_json::Value, Status> {
    let body = request
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|e| Status::internal(format!("inspect swarm rollout: {e}")))?
        .text()
        .await
        .map_err(|e| Status::internal(format!("read swarm rollout: {e}")))?;
    serde_json::from_str(&body).map_err(|e| Status::internal(format!("decode swarm rollout: {e}")))
}

#[cfg(test)]
mod rollout_spec_tests {
    use super::*;

    #[test]
    fn only_managed_single_overlay_apps_require_discovery() {
        let mut service = serde_json::json!({"Spec": {
            "Labels": {"ploydok.kind": "app", "ploydok.runtime": "swarm"},
            "TaskTemplate": {"Networks": [{"Target": "netid"}]}
        }});
        assert_eq!(app_overlay_target(&service), Some("netid"));
        service["Spec"]["Labels"]["ploydok.kind"] = "database".into();
        assert_eq!(app_overlay_target(&service), None);
        service["Spec"]["Labels"]["ploydok.kind"] = "app".into();
        service["Spec"]["TaskTemplate"]["Networks"] =
            serde_json::json!([{"Target":"a"},{"Target":"b"}]);
        assert_eq!(app_overlay_target(&service), None);
    }

    #[test]
    fn requires_the_actual_container_endpoint_in_the_right_service() {
        let network = serde_json::json!({
            "Containers": {"one": {"EndpointID":"a"}, "two":{"EndpointID":"b"}},
            "Services": {"app":{"Tasks":[{"EndpointID":"a"}]}, "other":{"Tasks":[{"EndpointID":"b"}]}}
        });
        assert_eq!(app_service_binding(&network, "app", "one"), "ready");
        assert_eq!(app_service_binding(&network, "app", "two"), "missing");
        assert_eq!(app_service_binding(&network, "lost", "two"), "missing");
        assert_eq!(app_service_binding(&network, "app", "new"), "pending");
        let incomplete = serde_json::json!({"Containers":network["Containers"]});
        assert_eq!(app_service_binding(&incomplete, "app", "one"), "pending");
    }

    #[test]
    fn first_service_update_does_not_require_a_rollback_spec() {
        let update = current_spec_update(42);
        assert_eq!(update.version, 42);
        assert_eq!(update.registry_auth_from, "spec");
        assert!(update.rollback.is_none());
    }

    #[test]
    fn same_image_with_changed_healthcheck_env_or_force_update_is_not_current() {
        let template = serde_json::json!({
            "ContainerSpec": {
                "Image": "traefik/whoami:v1.10",
                "Env": ["PORT=80"],
                "Healthcheck": { "Test": ["CMD", "probe", "81"] }
            },
            "ForceUpdate": 2
        });
        let current = serde_json::json!({ "Spec": template });
        assert!(task_matches_service_spec(&current, Some(&template)));
        let mut with_default_runtime = template.clone();
        with_default_runtime["Runtime"] = serde_json::json!("container");
        assert!(task_matches_service_spec(
            &current,
            Some(&with_default_runtime)
        ));
        with_default_runtime["Runtime"] = serde_json::json!("plugin");
        assert!(!task_matches_service_spec(
            &current,
            Some(&with_default_runtime)
        ));
        for field in ["Healthcheck", "Env", "ForceUpdate"] {
            let mut previous = current.clone();
            match field {
                "Healthcheck" => {
                    previous["Spec"]["ContainerSpec"][field]["Test"] =
                        serde_json::json!(["CMD", "probe", "80"])
                }
                "Env" => previous["Spec"]["ContainerSpec"][field] = serde_json::json!(["PORT=81"]),
                _ => previous["Spec"][field] = serde_json::json!(1),
            }
            assert!(
                !task_matches_service_spec(&previous, Some(&template)),
                "{field}"
            );
        }
        assert!(!task_matches_service_spec(&current, None));
    }
}

/// Docker Engine's build prune API is used directly because bollard does not
/// expose the full builder-prune option set. `all=1` is fixed here rather than
/// supplied by callers; it never addresses volumes. This cache names no owner,
/// so a shared host keeps it.
async fn prune_docker_build_cache(scope: CleanupScope) -> Result<i64, Status> {
    if !scope.includes_unmarked() {
        return Ok(0);
    }
    let output = docker_socket_post("/build/prune?all=1", "{}").await?;
    let response_body = output
        .split_once("\r\n\r\n")
        .map(|(_, body)| body)
        .unwrap_or(&output);
    let builder: serde_json::Value = serde_json::from_str(response_body)
        .map_err(|e| Status::internal(format!("decode build prune response: {e}")))?;
    Ok(builder
        .get("SpaceReclaimed")
        .and_then(|v| v.as_i64())
        .unwrap_or(0))
}

async fn docker_socket_post(path: &str, json_body: &str) -> Result<String, Status> {
    let mut stream = UnixStream::connect("/var/run/docker.sock")
        .await
        .map_err(|e| Status::internal(format!("connect docker socket: {e}")))?;
    let request = format!(
        "POST {path} HTTP/1.1\r\nHost: docker\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        json_body.len(),
        json_body
    );
    stream
        .write_all(request.as_bytes())
        .await
        .map_err(|e| Status::internal(format!("write docker socket: {e}")))?;
    let mut buf = Vec::new();
    stream
        .read_to_end(&mut buf)
        .await
        .map_err(|e| Status::internal(format!("read docker socket: {e}")))?;
    let text = String::from_utf8_lossy(&buf).to_string();
    let status_line = text.lines().next().unwrap_or_default();
    if status_line.contains(" 2") {
        Ok(text)
    } else if status_line.contains(" 409 ") {
        Err(Status::already_exists(text))
    } else {
        Err(Status::internal(text))
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// AgentService
// ─────────────────────────────────────────────────────────────────────────────

pub struct AgentService {
    docker: bollard::Docker,
    /// Pluggable validator — swap for StrictValidator in task 2.3.
    validator: Arc<dyn Validator>,
    /// Monitoring — background cache of container snapshots + ad-hoc ping.
    monitor: Arc<Monitor>,
    host_sampler: Arc<crate::host_stats::HostSampler>,
    memory_split: Arc<storage::MemorySplit>,
    cleanup_scope: CleanupScope,
    /// Audit log signer (Ed25519, persistent key).
    audit_signer: Arc<AuditSigner>,
}

impl AgentService {
    /// Construct the service. Monitor is created internally from a cloned Docker handle.
    /// The background poll task (2-second interval) is started automatically.
    pub fn new(
        docker: bollard::Docker,
        validator: Arc<dyn Validator>,
        audit_signer: Arc<AuditSigner>,
        host_sampler: Arc<crate::host_stats::HostSampler>,
    ) -> Self {
        let monitor = Monitor::new(docker.clone());
        // Spawn the poll loop immediately — cache will be warm within 2s.
        Arc::clone(&monitor).spawn_poll_task();
        Self {
            docker,
            validator,
            monitor,
            audit_signer,
            host_sampler,
            memory_split: Arc::default(),
            cleanup_scope: CleanupScope::from_env(),
        }
    }

    // Reuse the validated deployment pull RPC; cached images need no registry access.
    async fn ensure_image_present(
        &self,
        image: &str,
        registry_auth: Option<ploydok_proto::agent::RegistryAuth>,
    ) -> Result<(), Status> {
        match self.docker.inspect_image(image).await {
            Ok(_) => return Ok(()),
            Err(bollard::errors::Error::DockerResponseServerError {
                status_code: 404, ..
            }) => {}
            Err(error) => return Err(bollard_err("inspect_image", error)),
        }
        let pull = async {
            let mut stream = self
                .image_pull(Request::new(ImagePullRequest {
                    image: image.to_string(),
                    registry_auth,
                }))
                .await?
                .into_inner();
            while let Some(progress) = stream.next().await {
                progress?;
            }
            Ok::<(), Status>(())
        };
        tokio::time::timeout(Duration::from_secs(300), pull)
            .await
            .map_err(|_| {
                Status::deadline_exceeded(format!("image_pull {image}: timed out after 300s"))
            })?
            .map_err(|error| {
                Status::new(
                    error.code(),
                    format!("image_pull {image}: {}", error.message()),
                )
            })
    }

    async fn ensure_managed_container(&self, container_id: &str) -> Result<(), Status> {
        self.ensure_container_kind(container_id, true).await
    }

    /// Workload RPCs refuse `ploydok.kind=infra` (control-plane Postgres, Redis,
    /// Caddy, …). Logs and health inspect stay open so the API can follow Caddy.
    async fn ensure_workload_container(&self, container_id: &str) -> Result<(), Status> {
        self.ensure_container_kind(container_id, false).await
    }

    async fn ensure_container_kind(
        &self,
        container_id: &str,
        allow_infra: bool,
    ) -> Result<(), Status> {
        let inspect = match self.docker.inspect_container(container_id, None).await {
            Ok(inspect) => inspect,
            // Missing containers keep the RPC's own 404 / container_missing path.
            Err(bollard::errors::Error::DockerResponseServerError {
                status_code: 404, ..
            }) => return Ok(()),
            Err(e) => return Err(bollard_err("inspect_container", e)),
        };
        let labels = inspect
            .config
            .and_then(|config| config.labels)
            .unwrap_or_default();
        let kind = labels.get("ploydok.kind").map(String::as_str);
        if managed_kind_allows_rpc(kind, allow_infra) {
            return Ok(());
        }
        if kind.is_some_and(|kind| kind.trim() == "infra") {
            return Err(Status::permission_denied(
                "container is control-plane infrastructure (ploydok.kind=infra)",
            ));
        }
        Err(Status::permission_denied(
            "container is not managed by Ploydok (missing ploydok.kind label)",
        ))
    }
}

/// Pure label gate used by [`AgentService::ensure_container_kind`].
pub fn managed_kind_allows_rpc(kind: Option<&str>, allow_infra: bool) -> bool {
    let Some(kind) = kind.map(str::trim).filter(|kind| !kind.is_empty()) else {
        return false;
    };
    allow_infra || kind != "infra"
}

// ─────────────────────────────────────────────────────────────────────────────
// tonic Agent trait implementation
// ─────────────────────────────────────────────────────────────────────────────

#[tonic::async_trait]
impl Agent for AgentService {
    // ── ContainerCreate ──────────────────────────────────────────────────────

    async fn container_create(
        &self,
        request: Request<ContainerCreateRequest>,
    ) -> Result<Response<ContainerCreateResponse>, Status> {
        // SECURITY: API must enforce ownership before calling agent. The
        // agent only checks the request shape and the mTLS CN (logged below);
        // it does not verify that the caller owns the container being created.
        let client = client_identity_from_request(&request);
        let req = request.into_inner();
        audit_with_client("container_create", &req.name, Ok(()), &client);

        self.validator
            .validate_container_create(&req)
            .inspect_err(|s| {
                audit_with_client("container_create", &req.name, Err(s.message()), &client);
            })
            .map_err(|s| *s)?;
        crate::ingest::check_compose_runtime(req.compose.as_ref())?;

        if let Some(hc) = &req.healthcheck {
            http_probe::validate(&hc.test)?;
            http_probe::validate_mounts(
                &hc.test,
                req.volumes.iter().map(|v| v.container_path.as_str()),
            )?;
        }
        self.ensure_image_present(&req.image, None).await?;
        let probe_volume = if req
            .healthcheck
            .as_ref()
            .is_some_and(|hc| http_probe::is_managed(&hc.test))
        {
            Some(http_probe::ensure(&self.docker, &req.image).await?)
        } else {
            None
        };

        let entrypoint = if req
            .labels
            .get("ploydok.kind")
            .is_some_and(|kind| kind == "hook")
        {
            hook_entrypoint::resolve(&self.docker, &req.image).await?
        } else {
            None
        };

        // Build environment variables list.
        let env: Vec<String> = req.env.iter().map(|(k, v)| format!("{k}={v}")).collect();

        // Build bind-mount strings: "host_path:container_path[:ro]"
        let binds: Vec<String> = req
            .volumes
            .iter()
            .map(|v| {
                if v.read_only {
                    format!("{}:{}:ro", v.host_path, v.container_path)
                } else {
                    format!("{}:{}", v.host_path, v.container_path)
                }
            })
            .collect();

        // Build port bindings: {"container_port/proto": [PortBinding]}
        let port_bindings: HashMap<String, Option<Vec<PortBinding>>> = req
            .ports
            .iter()
            .map(|p| {
                let proto = if p.proto.is_empty() { "tcp" } else { &p.proto };
                let key = format!("{}/{}", p.container_port, proto);
                let binding = PortBinding {
                    // Empty host_ip is the legacy contract for existing API
                    // callers. Marketplace Docker services always send an
                    // explicit literal IP for published ports.
                    host_ip: Some(if p.host_ip.is_empty() {
                        "0.0.0.0".to_string()
                    } else {
                        p.host_ip.clone()
                    }),
                    host_port: Some(p.host_port.to_string()),
                };
                (key, Some(vec![binding]))
            })
            .collect();

        // Resource limits
        let host_config = HostConfig {
            init: app_init(&req.labels),
            log_config: Some(container_log_config()),
            mounts: probe_volume
                .as_deref()
                .map(|volume| vec![http_probe::mount(volume, true)]),
            binds: if binds.is_empty() { None } else { Some(binds) },
            port_bindings: if port_bindings.is_empty() {
                None
            } else {
                Some(port_bindings)
            },
            restart_policy: if req.restart_policy.is_empty() {
                None
            } else {
                Some(RestartPolicy {
                    name: Some(restart_policy_name(&req.restart_policy)),
                    maximum_retry_count: None,
                })
            },
            memory: req.resource_limits.as_ref().and_then(|r| {
                if r.memory_bytes > 0 {
                    Some(r.memory_bytes)
                } else {
                    None
                }
            }),
            // bollard uses nano_cpus (1e9 per CPU core)
            nano_cpus: req.resource_limits.as_ref().and_then(|r| {
                if r.cpu > 0.0 {
                    Some((r.cpu * 1_000_000_000.0) as i64)
                } else {
                    None
                }
            }),
            pids_limit: req.resource_limits.as_ref().and_then(|r| {
                if r.pids_limit > 0 {
                    Some(r.pids_limit)
                } else {
                    None
                }
            }),
            ..Default::default()
        };

        let healthcheck = req.healthcheck.as_ref().map(|hc| HealthConfig {
            test: if hc.test.is_empty() {
                None
            } else {
                Some(http_probe::docker_test(&hc.test))
            },
            interval: healthcheck_nanos(hc.interval_seconds),
            timeout: healthcheck_nanos(hc.timeout_seconds),
            retries: if hc.retries == 0 {
                None
            } else {
                Some(hc.retries as i64)
            },
            start_period: healthcheck_nanos(hc.start_period_seconds),
            start_interval: None,
        });

        let mut config = ContainerCreateBody {
            image: Some(req.image.clone()),
            env: if env.is_empty() { None } else { Some(env) },
            labels: if req.labels.is_empty() {
                None
            } else {
                Some(req.labels.clone())
            },
            entrypoint,
            cmd: if req.command.is_empty() {
                None
            } else {
                Some(req.command.clone())
            },
            user: if req.user.is_empty() {
                None
            } else {
                Some(req.user.clone())
            },
            healthcheck,
            host_config: Some(host_config),
            // Attach only the first requested network at create time. Docker's
            // create_container API silently drops extra EndpointsConfig entries
            // across versions; subsequent networks are wired via connect_network
            // below. Empty list → Docker default bridge.
            networking_config: {
                let first_network: Option<&str> = if !req.networks.is_empty() {
                    Some(req.networks[0].as_str())
                } else if !req.network.is_empty() {
                    Some(req.network.as_str())
                } else {
                    None
                };
                first_network.map(|name| {
                    let mut endpoints = HashMap::new();
                    endpoints.insert(name.to_string(), EndpointSettings::default());
                    NetworkingConfig {
                        endpoints_config: Some(endpoints),
                    }
                })
            },
            ..Default::default()
        };

        if let Some(runtime) = &req.compose {
            let binds: Vec<compose_runtime::Bind> = req
                .volumes
                .iter()
                .map(|v| (v.host_path.as_str(), v.container_path.as_str()))
                .collect();
            compose_runtime::prepare_storage(
                &self.docker,
                &req.image,
                &req.labels,
                &binds,
                runtime,
            )
            .await?;
            compose_runtime::apply_container(&mut config, runtime);
        }

        let options = CreateContainerOptions {
            name: Some(req.name.clone()),
            ..Default::default()
        };

        let network = stack_network::ensure(&self.docker, req.compose.as_ref(), "bridge").await?;
        let result = self
            .docker
            .create_container(Some(options), config)
            .await
            .map_err(|e| bollard_err("create_container", e))?;
        stack_network::connect(&self.docker, req.compose.as_ref(), &result.id).await?;
        drop(network);

        // Attach remaining networks explicitly. Required for cross-version
        // Docker compatibility: create_container only honors a single entry
        // in NetworkingConfig, so Caddy-reachable networks (e.g. ingress)
        // never attached when passed alongside a project network.
        if req.networks.len() > 1 {
            for name in req.networks.iter().skip(1) {
                let opts = bollard::models::NetworkConnectRequest {
                    container: result.id.clone(),
                    endpoint_config: Some(EndpointSettings::default()),
                };
                self.docker
                    .connect_network(name, opts)
                    .await
                    .map_err(|e| bollard_err("connect_network", e))?;
            }
        }

        audit_with_client("container_create", &req.name, Ok(()), &client);
        Ok(Response::new(ContainerCreateResponse {
            container_id: result.id,
            compose_applied: req.compose.is_some(),
        }))
    }

    // ── ContainerStart ───────────────────────────────────────────────────────

    async fn container_start(
        &self,
        request: Request<ContainerStartRequest>,
    ) -> Result<Response<ContainerStartResponse>, Status> {
        let req = request.into_inner();
        audit("container_start", &req.container_id, Ok(()));
        self.validator
            .validate_container_start(&req)
            .map_err(|e| *e)?;
        self.ensure_managed_container(&req.container_id).await?;

        self.docker
            .start_container(&req.container_id, None)
            .await
            .map_err(|e| bollard_err("start_container", e))?;

        audit("container_start", &req.container_id, Ok(()));
        Ok(Response::new(ContainerStartResponse {}))
    }

    // ── ContainerStop ────────────────────────────────────────────────────────

    async fn container_stop(
        &self,
        request: Request<ContainerStopRequest>,
    ) -> Result<Response<ContainerStopResponse>, Status> {
        let req = request.into_inner();
        audit("container_stop", &req.container_id, Ok(()));
        self.validator
            .validate_container_stop(&req)
            .map_err(|e| *e)?;
        self.ensure_managed_container(&req.container_id).await?;

        let options = if req.timeout_seconds > 0 {
            Some(StopContainerOptions {
                t: Some(
                    req.timeout_seconds
                        .try_into()
                        .map_err(|_| Status::invalid_argument("stop timeout out of range"))?,
                ),
                ..Default::default()
            })
        } else {
            None
        };

        self.docker
            .stop_container(&req.container_id, options)
            .await
            .map_err(|e| bollard_err("stop_container", e))?;

        audit("container_stop", &req.container_id, Ok(()));
        Ok(Response::new(ContainerStopResponse {}))
    }

    // ── ContainerRemove ──────────────────────────────────────────────────────

    async fn container_remove(
        &self,
        request: Request<ContainerRemoveRequest>,
    ) -> Result<Response<ContainerRemoveResponse>, Status> {
        let req = request.into_inner();
        audit("container_remove", &req.container_id, Ok(()));
        self.validator
            .validate_container_remove(&req)
            .map_err(|e| *e)?;
        self.ensure_managed_container(&req.container_id).await?;

        let options = RemoveContainerOptions {
            force: req.force,
            v: req.remove_volumes,
            link: false,
        };

        self.docker
            .remove_container(&req.container_id, Some(options))
            .await
            .map_err(|e| bollard_err("remove_container", e))?;
        stack_network::release(&self.docker);

        audit("container_remove", &req.container_id, Ok(()));
        Ok(Response::new(ContainerRemoveResponse {}))
    }

    // ── ContainerLogs (stream) ───────────────────────────────────────────────

    type ContainerLogsStream = ReceiverStream<Result<LogLine, Status>>;

    async fn container_logs(
        &self,
        request: Request<ContainerLogsRequest>,
    ) -> Result<Response<Self::ContainerLogsStream>, Status> {
        let req = request.into_inner();
        audit("container_logs", &req.container_id, Ok(()));
        self.ensure_managed_container(&req.container_id).await?;

        let tail_str = if req.tail > 0 {
            req.tail.to_string()
        } else {
            "all".to_string()
        };

        let options = LogsOptions {
            follow: req.follow,
            stdout: true,
            stderr: true,
            since: req
                .since_unix
                .try_into()
                .map_err(|_| Status::invalid_argument("log timestamp out of range"))?,
            until: 0,
            timestamps: true,
            tail: tail_str,
        };

        // Clone docker handle — bollard::Docker is cheaply cloneable (Arc inside).
        let docker = self.docker.clone();
        let container_id = req.container_id.clone();

        let (tx, rx) = mpsc::channel(64);
        tokio::spawn(async move {
            let mut stream = docker.logs(&container_id, Some(options));
            while let Some(item) = stream.next().await {
                match item {
                    Ok(log_output) => {
                        let (stream_name, raw) = match &log_output {
                            bollard::container::LogOutput::StdOut { message } => {
                                ("stdout", message.clone())
                            }
                            bollard::container::LogOutput::StdErr { message } => {
                                ("stderr", message.clone())
                            }
                            bollard::container::LogOutput::StdIn { message } => {
                                ("stdin", message.clone())
                            }
                            bollard::container::LogOutput::Console { message } => {
                                ("console", message.clone())
                            }
                        };
                        // Docker log line format with timestamps: "<rfc3339> <message>"
                        let raw_str = String::from_utf8_lossy(&raw);
                        let (timestamp, line) = if let Some(pos) = raw_str.find(' ') {
                            (&raw_str[..pos], raw_str[pos + 1..].trim_end_matches('\n'))
                        } else {
                            ("", raw_str.trim_end_matches('\n'))
                        };
                        let log_line = LogLine {
                            stream: stream_name.to_string(),
                            line: line.to_string(),
                            timestamp: timestamp.to_string(),
                        };
                        if tx.send(Ok(log_line)).await.is_err() {
                            break;
                        }
                    }
                    Err(e) => {
                        tracing::error!(
                            container_id = %container_id,
                            error = %e,
                            "container_logs stream error"
                        );
                        let _ = tx.send(Err(Status::internal(e.to_string()))).await;
                        break;
                    }
                }
            }
        });

        Ok(Response::new(ReceiverStream::new(rx)))
    }

    // ── ContainerStats (stream) ──────────────────────────────────────────────

    type ContainerStatsStream = ReceiverStream<Result<StatsFrame, Status>>;

    async fn container_stats(
        &self,
        request: Request<ContainerStatsRequest>,
    ) -> Result<Response<Self::ContainerStatsStream>, Status> {
        let req = request.into_inner();
        audit("container_stats", &req.container_id, Ok(()));
        self.ensure_workload_container(&req.container_id).await?;

        let options = StatsOptions {
            stream: req.stream,
            one_shot: !req.stream,
        };

        let docker = self.docker.clone();
        let container_id = req.container_id.clone();

        let (tx, rx) = mpsc::channel(16);
        tokio::spawn(async move {
            let mut stream = docker.stats(&container_id, Some(options));
            while let Some(item) = stream.next().await {
                match item {
                    Ok(stats) => {
                        let cpu_percent = monitor::cpu_usage_cores(&stats);
                        let (usage, limit) = monitor::memory_usage(&stats);
                        let memory_bytes = usage as i64;
                        let memory_limit_bytes = limit as i64;

                        // Network I/O: sum all interfaces.
                        let (net_rx, net_tx) = stats
                            .networks
                            .as_ref()
                            .map(|nets| {
                                nets.values().fold((0i64, 0i64), |(rx, tx), iface| {
                                    (
                                        rx + iface.rx_bytes.unwrap_or(0) as i64,
                                        tx + iface.tx_bytes.unwrap_or(0) as i64,
                                    )
                                })
                            })
                            .unwrap_or((0, 0));

                        let frame = StatsFrame {
                            container_id: container_id.clone(),
                            timestamp_ns: 0,
                            cpu_percent,
                            memory_bytes,
                            memory_limit_bytes,
                            net_rx_bytes: net_rx,
                            net_tx_bytes: net_tx,
                        };

                        if tx.send(Ok(frame)).await.is_err() {
                            break;
                        }
                    }
                    Err(e) => {
                        tracing::error!(
                            container_id = %container_id,
                            error = %e,
                            "container_stats stream error"
                        );
                        let _ = tx.send(Err(Status::internal(e.to_string()))).await;
                        break;
                    }
                }
            }
        });

        Ok(Response::new(ReceiverStream::new(rx)))
    }

    // ── ImagePull (stream) ───────────────────────────────────────────────────

    type ImagePullStream = ReceiverStream<Result<PullProgress, Status>>;

    async fn image_pull(
        &self,
        request: Request<ImagePullRequest>,
    ) -> Result<Response<Self::ImagePullStream>, Status> {
        let req = request.into_inner();
        audit("image_pull", &req.image, Ok(()));
        self.validator.validate_image_pull(&req).map_err(|e| *e)?;

        let options = CreateImageOptions {
            from_image: Some(req.image.clone()),
            ..Default::default()
        };

        // Registry auth is optional; only materialise it when either credential field is set.
        let credentials = req.registry_auth.as_ref().and_then(|a| {
            if a.username.is_empty() && a.password.is_empty() {
                None
            } else {
                Some(bollard::auth::DockerCredentials {
                    username: Some(a.username.clone()),
                    password: Some(a.password.clone()),
                    ..Default::default()
                })
            }
        });

        let docker = self.docker.clone();
        let image = req.image.clone();

        let (tx, rx) = mpsc::channel(64);
        tokio::spawn(async move {
            let mut stream = docker.create_image(Some(options), None, credentials);
            while let Some(item) = stream.next().await {
                match item {
                    Ok(info) => {
                        let progress = PullProgress {
                            status: info.status.unwrap_or_default(),
                            layer_id: info.id.unwrap_or_default(),
                            current: info
                                .progress_detail
                                .as_ref()
                                .and_then(|d| d.current)
                                .unwrap_or(0),
                            total: info
                                .progress_detail
                                .as_ref()
                                .and_then(|d| d.total)
                                .unwrap_or(0),
                        };
                        if tx.send(Ok(progress)).await.is_err() {
                            break;
                        }
                    }
                    Err(e) => {
                        tracing::error!(image = %image, error = %e, "image_pull stream error");
                        // Bollard's Display omits the registry's DockerStreamError detail.
                        let detail = match e {
                            bollard::errors::Error::DockerStreamError { error } => error,
                            other => other.to_string(),
                        };
                        let _ = tx.send(Err(Status::internal(detail))).await;
                        break;
                    }
                }
            }
        });

        Ok(Response::new(ReceiverStream::new(rx)))
    }

    // ── ImageBuild (stream) ──────────────────────────────────────────────────
    //
    // v1 simplification: context files and the Dockerfile are assembled into a
    // tar archive in-memory, then sent as a single body to Docker.

    type ImageBuildStream = ReceiverStream<Result<BuildProgress, Status>>;

    async fn image_build(
        &self,
        request: Request<ImageBuildRequest>,
    ) -> Result<Response<Self::ImageBuildStream>, Status> {
        let req = request.into_inner();
        audit("image_build", &req.tag, Ok(()));
        self.validator.validate_image_build(&req).map_err(|e| *e)?;
        crate::ingest::check_image_build(&req)?;

        // Build an in-memory tar containing the Dockerfile + context files.
        let tar_bytes = build_tar_context(&req)
            .map_err(|e| Status::invalid_argument(format!("tar build error: {e}")))?;

        let build_args: HashMap<String, String> = req.build_args.clone();
        let options = BuildImageOptions {
            dockerfile: "Dockerfile".to_string(),
            t: Some(req.tag.clone()),
            buildargs: Some(build_args),
            rm: true,
            ..Default::default()
        };

        let docker = self.docker.clone();
        let tag = req.tag.clone();

        let (tx, rx) = mpsc::channel(64);
        tokio::spawn(async move {
            let mut stream =
                docker.build_image(options, None, Some(bollard::body_full(tar_bytes.into())));
            while let Some(item) = stream.next().await {
                match item {
                    Ok(info) => {
                        let progress = BuildProgress {
                            stream: info.stream.unwrap_or_default(),
                            error: info
                                .error_detail
                                .and_then(|e| e.message)
                                .unwrap_or_default(),
                        };
                        if tx.send(Ok(progress)).await.is_err() {
                            break;
                        }
                    }
                    Err(e) => {
                        tracing::error!(tag = %tag, error = %e, "image_build stream error");
                        let _ = tx.send(Err(Status::internal(e.to_string()))).await;
                        break;
                    }
                }
            }
        });

        Ok(Response::new(ReceiverStream::new(rx)))
    }

    // ── ImageDf ──────────────────────────────────────────────────────────────
    //
    // `docker system df` equivalent. Read-only and host-scoped, so no per-container
    // guard applies. Feeds the disk-usage / reclaim panel.

    async fn image_df(
        &self,
        _request: Request<ImageDfRequest>,
    ) -> Result<Response<ImageDfResponse>, Status> {
        let (df, folders, registry) = tokio::join!(
            cleanup::disk_usage(&self.docker),
            storage::folders(),
            registry::usage(&self.docker),
        );
        let df = df?;
        let registry = registry
            .inspect_err(|error| tracing::warn!(%error, "registry size unavailable"))
            .ok();
        // The disk measurements stay available when networks cannot be listed.
        let networks = cleanup::unused_networks(&self.docker, self.cleanup_scope)
            .await
            .unwrap_or_else(|error| {
                tracing::warn!(%error, "unused networks unavailable");
                Vec::new()
            });
        let cleanup_inventory = CleanupInventory {
            candidates: cleanup::candidates(&df, &networks, self.cleanup_scope),
        };

        let mut categories = Vec::new();
        let mut top_consumers = Vec::new();
        let mut cleanup_reclaimable_bytes: i64 = 0;

        if let Some(images) = df.images.as_ref() {
            for image in images {
                let exclusive_size = if image.shared_size >= 0 {
                    image.size.saturating_sub(image.shared_size).max(0)
                } else {
                    0
                };
                if image.containers == 0 && self.cleanup_scope.includes_image(image) {
                    cleanup_reclaimable_bytes =
                        cleanup_reclaimable_bytes.saturating_add(exclusive_size);
                }
                top_consumers.push(DiskUsageConsumer {
                    kind: "images".to_string(),
                    name: image
                        .repo_tags
                        .iter()
                        .find(|tag| tag.as_str() != "<none>:<none>")
                        .cloned()
                        .unwrap_or_else(|| image.id.clone()),
                    size_bytes: exclusive_size,
                });
            }
            let total: i64 = images.iter().map(|i| i.size).sum();
            // An image is reclaimable when no container references it.
            let reclaimable: i64 = images
                .iter()
                .filter(|i| i.containers <= 0)
                .map(|i| i.size)
                .sum();
            categories.push(DiskUsageCategory {
                kind: "images".to_string(),
                total_bytes: total,
                reclaimable_bytes: reclaimable,
                count: images.len() as i64,
            });
        }

        if let Some(containers) = df.containers.as_ref() {
            for container in containers {
                top_consumers.push(DiskUsageConsumer {
                    kind: "containers".to_string(),
                    name: container
                        .names
                        .as_ref()
                        .and_then(|names| names.first())
                        .map(|name| name.trim_start_matches('/').to_string())
                        .or_else(|| container.id.clone())
                        .unwrap_or_default(),
                    size_bytes: container.size_rw.unwrap_or(0).max(0),
                });
            }
            let total: i64 = containers.iter().filter_map(|c| c.size_rw).sum();
            categories.push(DiskUsageCategory {
                kind: "containers".to_string(),
                total_bytes: total,
                reclaimable_bytes: 0,
                count: containers.len() as i64,
            });
        }

        if let Some(volumes) = df.volumes.as_ref() {
            for volume in volumes {
                if let Some(usage) = volume.usage_data.as_ref() {
                    top_consumers.push(DiskUsageConsumer {
                        kind: "volumes".to_string(),
                        name: volume.name.clone(),
                        size_bytes: usage.size.max(0),
                    });
                }
            }
            let total: i64 = volumes
                .iter()
                .filter_map(|v| v.usage_data.as_ref().map(|u| u.size))
                .sum();
            let reclaimable: i64 = volumes
                .iter()
                .filter_map(|v| v.usage_data.as_ref())
                .filter(|u| u.ref_count <= 0)
                .map(|u| u.size)
                .sum();
            categories.push(DiskUsageCategory {
                kind: "volumes".to_string(),
                total_bytes: total,
                reclaimable_bytes: reclaimable,
                count: volumes.len() as i64,
            });
        }

        if let Some(build_cache) = df.build_cache.as_ref() {
            for cache in build_cache
                .iter()
                .filter(|cache| cache.shared == Some(false))
            {
                let size = cache.size.unwrap_or(0).max(0);
                if cache.in_use == Some(false) && self.cleanup_scope.includes_unmarked() {
                    cleanup_reclaimable_bytes = cleanup_reclaimable_bytes.saturating_add(size);
                }
                top_consumers.push(DiskUsageConsumer {
                    kind: "build_cache".to_string(),
                    name: cache.id.clone().unwrap_or_default(),
                    size_bytes: size,
                });
            }
            let total: i64 = build_cache.iter().filter_map(|b| b.size).sum();
            let reclaimable: i64 = build_cache
                .iter()
                .filter(|b| !b.in_use.unwrap_or(false))
                .filter_map(|b| b.size)
                .sum();
            categories.push(DiskUsageCategory {
                kind: "build_cache".to_string(),
                total_bytes: total,
                reclaimable_bytes: reclaimable,
                count: build_cache.len() as i64,
            });
        }

        top_consumers.retain(|consumer| consumer.size_bytes > 0);
        top_consumers.sort_by(|a, b| b.size_bytes.cmp(&a.size_bytes).then(a.name.cmp(&b.name)));

        Ok(Response::new(ImageDfResponse {
            categories,
            layers_size_bytes: df.layers_size,
            top_consumers,
            cleanup_reclaimable_bytes: Some(cleanup_reclaimable_bytes),
            cleanup_inventory: Some(cleanup_inventory),
            container_sizes: cleanup::container_sizes(&df),
            storage: folders.map(|folders| StorageUsage {
                items: storage::items(&df, &folders, registry.as_ref()),
            }),
            registry,
        }))
    }

    // ── ImagePrune ───────────────────────────────────────────────────────────
    //
    // Reclaims only dangling images older than a mandatory bounded cutoff.
    // Global unused-image pruning is deliberately absent even when a permissive
    // development validator is injected.

    async fn image_prune(
        &self,
        request: Request<ImagePruneRequest>,
    ) -> Result<Response<ImagePruneResponse>, Status> {
        let req = request.into_inner();
        self.validator.validate_image_prune(&req).map_err(|e| *e)?;
        // An untagged image names no owner. DockerCleanup removes Ploydok's own.
        if !self.cleanup_scope.includes_unmarked() {
            return Ok(Response::new(ImagePruneResponse::default()));
        }
        let mut filters: HashMap<String, Vec<String>> = HashMap::new();
        filters.insert("dangling".to_string(), vec!["true".to_string()]);
        filters.insert("until".to_string(), vec![req.until_unix.to_string()]);

        let result = match self
            .docker
            .prune_images(Some(PruneImagesOptions {
                filters: Some(filters),
            }))
            .await
        {
            Ok(result) => result,
            Err(error) => {
                let status = bollard_err("prune_images", error);
                audit("image_prune", "dangling", Err(status.message()));
                return Err(status);
            }
        };
        audit("image_prune", "dangling", Ok(()));

        Ok(Response::new(ImagePruneResponse {
            images_deleted: result.images_deleted.map(|v| v.len() as i32).unwrap_or(0),
            space_reclaimed_bytes: result.space_reclaimed.unwrap_or(0),
        }))
    }

    async fn image_push(
        &self,
        request: Request<ImagePushRequest>,
    ) -> Result<Response<ImagePushResponse>, Status> {
        let req = request.into_inner();
        self.validator.validate_image_push(&req).map_err(|e| *e)?;
        let (repository, tag) = split_image_tag(&req.image);
        let credentials = registry_credentials(req.registry_auth.as_ref());
        let mut stream = self.docker.push_image(
            repository,
            Some(PushImageOptions {
                tag: Some(tag.to_string()),
                ..Default::default()
            }),
            credentials.clone(),
        );
        while let Some(item) = stream.next().await {
            let info = item.map_err(|e| bollard_err("push_image", e))?;
            validate_push_frame(info)?;
        }
        let inspect = self
            .docker
            .inspect_registry_image(&req.image, credentials)
            .await
            .map_err(|e| bollard_err("inspect exact pushed image", e))?;
        let digest = validate_distribution_digest(&req.image, inspect.descriptor.digest)?;
        audit("image_push", &req.image, Ok(()));
        Ok(Response::new(ImagePushResponse { digest }))
    }

    async fn image_remove(
        &self,
        request: Request<ImageRemoveRequest>,
    ) -> Result<Response<ImageRemoveResponse>, Status> {
        let req = request.into_inner();
        self.validator.validate_image_remove(&req).map_err(|e| *e)?;
        if req.all_tags {
            // Enforce scope even with the development permissive validator.
            validate_image_repository_remove(&req.image).map_err(|e| *e)?;
            let images = self
                .docker
                .list_images(Some(ListImagesOptions {
                    all: true,
                    ..Default::default()
                }))
                .await
                .map_err(|e| bollard_err("list_images", e))?;
            let references = repository_image_references(
                &req.image,
                images
                    .into_iter()
                    .flat_map(|image| image.repo_tags.into_iter().chain(image.repo_digests)),
            );
            let mut errors = Vec::new();
            for reference in references {
                match self
                    .docker
                    .remove_image(
                        &reference,
                        Some(RemoveImageOptions {
                            force: false,
                            noprune: true,
                            ..Default::default()
                        }),
                        None,
                    )
                    .await
                {
                    Ok(_) => (),
                    Err(bollard::errors::Error::DockerResponseServerError {
                        status_code: 404,
                        ..
                    }) => (),
                    Err(error) => errors.push(format!("{reference}: {error}")),
                }
            }
            if !errors.is_empty() {
                return Err(Status::internal(errors.join("; ")));
            }
            audit("image_remove_repository", &req.image, Ok(()));
            return Ok(Response::new(ImageRemoveResponse { deleted: true }));
        }
        self.docker
            .remove_image(
                &req.image,
                Some(RemoveImageOptions {
                    force: false,
                    noprune: false,
                    ..Default::default()
                }),
                None,
            )
            .await
            .map_err(|e| bollard_err("remove_image", e))?;
        audit("image_remove", &req.image, Ok(()));
        Ok(Response::new(ImageRemoveResponse { deleted: true }))
    }

    async fn build_cache_prune(
        &self,
        request: Request<BuildCachePruneRequest>,
    ) -> Result<Response<BuildCachePruneResponse>, Status> {
        let req = request.into_inner();
        self.validator
            .validate_build_cache_prune(&req)
            .map_err(|e| *e)?;
        if !self.cleanup_scope.includes_unmarked() {
            return Ok(Response::new(BuildCachePruneResponse::default()));
        }
        let mut query = Vec::new();
        let filters = format!(r#"{{"until":["{}"]}}"#, req.until_unix);
        query.push(format!("filters={}", percent_encode_query(&filters)));
        query.push(format!("keep-storage={}", req.keep_storage_bytes));
        // `/build/prune` without a version prefix lets the daemon negotiate its
        // own supported API. Docker 24 exposes API 1.43 and rejects `/v1.45`.
        let output = docker_socket_post(&format!("/build/prune?{}", query.join("&")), "{}").await?;
        let response_body = output
            .split_once("\r\n\r\n")
            .map(|(_, body)| body)
            .unwrap_or(&output);
        let body: serde_json::Value = serde_json::from_str(response_body)
            .map_err(|e| Status::internal(format!("decode build prune response: {e}")))?;
        let reclaimed = body
            .get("SpaceReclaimed")
            .and_then(|v| v.as_i64())
            .unwrap_or(0);
        audit("build_cache_prune", "host", Ok(()));
        Ok(Response::new(BuildCachePruneResponse {
            space_reclaimed_bytes: reclaimed,
        }))
    }

    // ── DockerCleanup ───────────────────────────────────────────────────────
    //
    // Fixed policy, deliberately not a generic Docker command endpoint. Images
    // of a container, running or kept stopped, and of a Swarm service stay;
    // volumes are never passed to any prune operation. On a shared host only what
    // belongs to Ploydok is removed (see CleanupScope).
    async fn docker_cleanup(
        &self,
        _request: Request<DockerCleanupRequest>,
    ) -> Result<Response<DockerCleanupResponse>, Status> {
        let stopped_containers_deleted =
            cleanup::remove_stopped_containers(&self.docker, self.cleanup_scope).await?;

        let (unused_images_deleted, images_space_reclaimed_bytes) =
            cleanup::remove_unused_images(&self.docker, self.cleanup_scope).await?;

        let builder_reclaimed = prune_docker_build_cache(self.cleanup_scope).await?;

        let unused_networks_deleted =
            cleanup::remove_unused_networks(&self.docker, self.cleanup_scope).await?;

        audit(
            "docker_cleanup",
            "containers,images,builder,networks:no-volumes",
            Ok(()),
        );
        Ok(Response::new(DockerCleanupResponse {
            stopped_containers_deleted,
            unused_images_deleted,
            images_space_reclaimed_bytes,
            builder_cache_space_reclaimed_bytes: builder_reclaimed,
            unused_networks_deleted,
        }))
    }

    async fn docker_cleanup_selected(
        &self,
        request: Request<DockerCleanupSelectedRequest>,
    ) -> Result<Response<DockerCleanupSelectedResponse>, Status> {
        cleanup::clean_selected(&self.docker, request.into_inner(), self.cleanup_scope)
            .await
            .map(Response::new)
    }

    async fn registry_garbage_collect(
        &self,
        request: Request<RegistryGarbageCollectRequest>,
    ) -> Result<Response<RegistryGarbageCollectResponse>, Status> {
        let req = request.into_inner();
        self.validator
            .validate_registry_garbage_collect(&req)
            .map_err(|e| *e)?;
        let config_path = if req.config_path.is_empty() {
            registry::DEFAULT_CONFIG
        } else {
            req.config_path.as_str()
        };
        if !config_path.starts_with("/etc/docker/registry/") {
            return Err(Status::invalid_argument(
                "registry config_path is outside the allowed directory",
            ));
        }
        let (container_id, collected) =
            registry::garbage_collect(&self.docker, config_path).await?;
        audit("registry_garbage_collect", &container_id, Ok(()));
        Ok(Response::new(collected))
    }

    // ── RegistryImageDigest ──────────────────────────────────────────────────
    //
    // Resolves the CURRENT manifest digest of an image reference in its registry
    // WITHOUT pulling it (bollard inspect_registry_image). The image auto-update
    // watch compares this against the last-seen digest to detect a moved tag.

    async fn registry_image_digest(
        &self,
        request: Request<RegistryImageDigestRequest>,
    ) -> Result<Response<RegistryImageDigestResponse>, Status> {
        let req = request.into_inner();

        let credentials = req.registry_auth.as_ref().and_then(|a| {
            if a.username.is_empty() && a.password.is_empty() {
                None
            } else {
                Some(DockerCredentials {
                    username: Some(a.username.clone()),
                    password: Some(a.password.clone()),
                    ..Default::default()
                })
            }
        });

        let inspect = self
            .docker
            .inspect_registry_image(&req.image, credentials)
            .await
            .map_err(|e| bollard_err("inspect_registry_image", e))?;

        Ok(Response::new(RegistryImageDigestResponse {
            digest: inspect.descriptor.digest.unwrap_or_default(),
        }))
    }

    // ── NetworkCreate ────────────────────────────────────────────────────────

    async fn network_create(
        &self,
        request: Request<NetworkCreateRequest>,
    ) -> Result<Response<NetworkCreateResponse>, Status> {
        let req = request.into_inner();
        audit("network_create", &req.name, Ok(()));
        self.validator
            .validate_network_create(&req)
            .map_err(|e| *e)?;

        let driver = if req.driver.is_empty() {
            "bridge".to_string()
        } else {
            req.driver.clone()
        };

        let config = bollard::models::NetworkCreateRequest {
            name: req.name.clone(),
            driver: Some(driver),
            attachable: Some(req.attachable),
            labels: Some(req.labels.clone()),
            ..Default::default()
        };

        let result = self
            .docker
            .create_network(config)
            .await
            .map_err(|e| bollard_err("create_network", e))?;

        audit("network_create", &req.name, Ok(()));
        Ok(Response::new(NetworkCreateResponse {
            network_id: result.id,
        }))
    }

    // ── NetworkRemove ────────────────────────────────────────────────────────

    async fn network_remove(
        &self,
        request: Request<NetworkRemoveRequest>,
    ) -> Result<Response<NetworkRemoveResponse>, Status> {
        let req = request.into_inner();
        if let Err(error) = self.validator.validate_network_remove(&req) {
            audit("network_remove", &req.network_id, Err(error.message()));
            return Err(*error);
        }
        if let Err(error) =
            resolve_and_validate_workload_network(&self.docker, &req.network_id).await
        {
            audit("network_remove", &req.network_id, Err(error.message()));
            return Err(error);
        }

        if let Err(error) = self.docker.remove_network(&req.network_id).await {
            let status = bollard_err("remove_network", error);
            audit("network_remove", &req.network_id, Err(status.message()));
            return Err(status);
        }

        audit("network_remove", &req.network_id, Ok(()));
        Ok(Response::new(NetworkRemoveResponse {}))
    }

    async fn ingress_status(
        &self,
        _request: Request<ploydok_proto::agent::IngressStatusRequest>,
    ) -> Result<Response<ploydok_proto::agent::IngressStatusResponse>, Status> {
        Ok(Response::new(ingress_network::status(&self.docker).await?))
    }

    // ── NetworkConnect ───────────────────────────────────────────────────────

    async fn network_connect(
        &self,
        request: Request<NetworkConnectRequest>,
    ) -> Result<Response<NetworkConnectResponse>, Status> {
        let req = request.into_inner();
        let target = format!("{}→{}", req.container_id, req.network_id);
        if let Err(error) = self.validator.validate_network_connect(&req) {
            audit("network_connect", &target, Err(error.message()));
            return Err(*error);
        }
        if let Err(error) =
            resolve_and_validate_workload_network(&self.docker, &req.network_id).await
        {
            audit("network_connect", &target, Err(error.message()));
            return Err(error);
        }

        if ingress_network::reconcile(&self.docker, &req.container_id, &req.network_id, true)
            .await?
        {
            audit("network_connect", &target, Ok(()));
            return Ok(Response::new(NetworkConnectResponse {}));
        }

        let endpoint_config = EndpointSettings {
            aliases: if req.aliases.is_empty() {
                None
            } else {
                Some(req.aliases.clone())
            },
            ..Default::default()
        };
        let opts = bollard::models::NetworkConnectRequest {
            container: req.container_id.clone(),
            endpoint_config: Some(endpoint_config),
        };

        if let Err(error) = self.docker.connect_network(&req.network_id, opts).await {
            let status = bollard_err("connect_network", error);
            audit("network_connect", &target, Err(status.message()));
            return Err(status);
        }

        audit("network_connect", &target, Ok(()));
        Ok(Response::new(NetworkConnectResponse {}))
    }

    // ── NetworkDisconnect ────────────────────────────────────────────────────

    async fn network_disconnect(
        &self,
        request: Request<NetworkDisconnectRequest>,
    ) -> Result<Response<NetworkDisconnectResponse>, Status> {
        let req = request.into_inner();
        let target = format!("{}→{}", req.container_id, req.network_id);
        if let Err(error) = self.validator.validate_network_disconnect(&req) {
            audit("network_disconnect", &target, Err(error.message()));
            return Err(*error);
        }
        if let Err(error) =
            resolve_and_validate_workload_network(&self.docker, &req.network_id).await
        {
            audit("network_disconnect", &target, Err(error.message()));
            return Err(error);
        }

        if ingress_network::reconcile(&self.docker, &req.container_id, &req.network_id, false)
            .await?
        {
            audit("network_disconnect", &target, Ok(()));
            return Ok(Response::new(NetworkDisconnectResponse {}));
        }

        let opts = bollard::models::NetworkDisconnectRequest {
            container: req.container_id.clone(),
            force: Some(req.force),
        };

        if let Err(error) = self.docker.disconnect_network(&req.network_id, opts).await {
            let status = bollard_err("disconnect_network", error);
            audit("network_disconnect", &target, Err(status.message()));
            return Err(status);
        }

        audit("network_disconnect", &target, Ok(()));
        Ok(Response::new(NetworkDisconnectResponse {}))
    }

    // ── ListContainers (monitoring snapshot) ─────────────────────────────────

    async fn list_containers(
        &self,
        request: Request<ListContainersRequest>,
    ) -> Result<Response<ListContainersResponse>, Status> {
        let req = request.into_inner();
        let resp = if req.kind_filter == "service" {
            self.monitor
                .list_services()
                .await
                .map_err(|e| bollard_err("list_service_containers", e))?
        } else {
            self.monitor
                .list(&req)
                .await
                .map_err(|e| bollard_err("list_containers", e))?
        };
        Ok(Response::new(resp))
    }

    // ── PingContainer (ad-hoc HTTP health check) ──────────────────────────────

    async fn ping_container(
        &self,
        request: Request<PingContainerRequest>,
    ) -> Result<Response<PingContainerResponse>, Status> {
        let req = request.into_inner();
        audit("ping_container", &req.container_id, Ok(()));
        self.ensure_workload_container(&req.container_id).await?;
        let resp = self.monitor.ping(req).await;
        Ok(Response::new(resp))
    }

    // ── InspectContainerHealth (read Docker State.Health.Status) ──────────────
    //
    // Used by the API runner to poll health without crossing per-project
    // bridges. The agent runs in its own compose service (network: ploydok +
    // ploydok-public) and is not joined to the per-project networks; doing
    // an HTTP probe against the container IP would always time out. Reading
    // the daemon-maintained health state via inspect_container() goes through
    // the Docker socket, no Docker network traversal involved.
    async fn inspect_container_health(
        &self,
        request: Request<InspectContainerHealthRequest>,
    ) -> Result<Response<InspectContainerHealthResponse>, Status> {
        let req = request.into_inner();
        self.validator
            .validate_inspect_container_health(&req)
            .map_err(|e| *e)?;
        audit("inspect_container_health", &req.container_id, Ok(()));
        self.ensure_managed_container(&req.container_id).await?;
        let resp = self.monitor.inspect_health(&req.container_id).await;
        Ok(Response::new(resp))
    }

    // ── ContainerExec (bidi streaming) ───────────────────────────────────────

    type ContainerExecStream = ReceiverStream<Result<ExecFrame, Status>>;

    async fn container_exec(
        &self,
        request: Request<tonic::Streaming<ExecFrame>>,
    ) -> Result<Response<Self::ContainerExecStream>, Status> {
        // SECURITY: API must enforce ownership. Cmd[1..] is intentionally NOT
        // sanitized — the API is responsible for vetting the shell payload.
        let client = client_identity_from_request(&request);
        let mut in_stream = request.into_inner();

        // ── Step 1: expect first frame to be ExecStart ───────────────────────
        let first = in_stream
            .message()
            .await
            .map_err(|e| Status::internal(format!("stream recv error: {e}")))?
            .ok_or_else(|| Status::invalid_argument("stream closed before ExecStart"))?;

        let start = validate_first_exec_frame(first)?;

        // ── Step 2: validate ─────────────────────────────────────────────────
        self.validator
            .validate_container_exec(&start)
            .map_err(|e| *e)?;
        self.ensure_workload_container(&start.container_id).await?;

        tracing::info!(container_id = %start.container_id, "exec start");
        audit_with_client("container_exec", &start.container_id, Ok(()), &client);

        let container_id = start.container_id.clone();
        let tty = start.tty;

        // ── Step 3: create exec ──────────────────────────────────────────────
        let user_opt = if start.user.is_empty() {
            None
        } else {
            Some(start.user.clone())
        };

        let create_opts = CreateExecOptions {
            attach_stdin: Some(true),
            attach_stdout: Some(true),
            attach_stderr: Some(true),
            tty: Some(tty),
            cmd: Some(start.cmd.iter().map(|s| s.as_str()).collect()),
            user: user_opt.as_deref(),
            ..Default::default()
        };

        let exec_id = self
            .docker
            .create_exec(&container_id, create_opts)
            .await
            .map_err(|e| bollard_err("create_exec", e))?
            .id;

        // ── Step 4: start exec ───────────────────────────────────────────────
        let start_opts = StartExecOptions {
            detach: false,
            tty,
            ..Default::default()
        };

        let attached = self
            .docker
            .start_exec(&exec_id, Some(start_opts))
            .await
            .map_err(|e| bollard_err("start_exec", e))?;

        let (mut output, mut input) = match attached {
            StartExecResults::Attached { output, input } => (output, input),
            StartExecResults::Detached => {
                return Err(Status::internal("exec returned detached — unexpected"));
            }
        };

        // ── Step 5: initial resize if tty ─────────────────────────────────────
        if tty && (start.cols > 0 || start.rows > 0) {
            let _ = self
                .docker
                .resize_exec(
                    &exec_id,
                    ResizeExecOptions {
                        height: start.rows as u16,
                        width: start.cols as u16,
                    },
                )
                .await;
        }

        // ── Step 6: channel + background tasks ───────────────────────────────
        let (tx, rx) = mpsc::channel::<Result<ExecFrame, Status>>(64);

        // Send ExecReady
        let _ = tx
            .send(Ok(ExecFrame {
                payload: Some(exec_frame::Payload::Ready(
                    ploydok_proto::agent::ExecReady {
                        exec_id: exec_id.clone(),
                    },
                )),
            }))
            .await;

        let docker_output = self.docker.clone();
        let exec_id_output = exec_id.clone();
        let tx_out = tx.clone();

        // Task (b): Docker output → client
        let output_task = tokio::spawn(async move {
            // Inactivity deadline (600s)
            let idle_timeout = Duration::from_secs(600);
            let mut deadline = Instant::now() + idle_timeout;

            loop {
                let sleep = tokio::time::sleep_until(deadline);
                tokio::select! {
                    biased;
                    item = output.next() => {
                        match item {
                            Some(Ok(log_output)) => {
                                deadline = Instant::now() + idle_timeout;
                                let frame = match log_output {
                                    bollard::container::LogOutput::StdOut { message } => ExecFrame {
                                        payload: Some(exec_frame::Payload::Stdout(message.to_vec())),
                                    },
                                    bollard::container::LogOutput::StdErr { message } => ExecFrame {
                                        payload: Some(exec_frame::Payload::Stderr(message.to_vec())),
                                    },
                                    // In TTY mode bollard routes everything to StdOut.
                                    // Console output is also treated as stdout.
                                    bollard::container::LogOutput::Console { message } => ExecFrame {
                                        payload: Some(exec_frame::Payload::Stdout(message.to_vec())),
                                    },
                                    bollard::container::LogOutput::StdIn { .. } => continue,
                                };
                                if tx_out.send(Ok(frame)).await.is_err() {
                                    break;
                                }
                            }
                            Some(Err(e)) => {
                                tracing::error!(error = %e, "exec output stream error");
                                let _ = tx_out
                                    .send(Err(Status::internal(e.to_string())))
                                    .await;
                                break;
                            }
                            None => {
                                // Process exited — inspect for exit code.
                                let code = docker_output
                                    .inspect_exec(&exec_id_output)
                                    .await
                                    .ok()
                                    .and_then(|info| info.exit_code)
                                    .unwrap_or(0) as i32;

                                tracing::info!(
                                    exec_id = %exec_id_output,
                                    exit_code = code,
                                    "exec process exited"
                                );

                                let _ = tx_out
                                    .send(Ok(ExecFrame {
                                        payload: Some(exec_frame::Payload::Exit(
                                            ploydok_proto::agent::ExecExit { code },
                                        )),
                                    }))
                                    .await;
                                break;
                            }
                        }
                    }
                    _ = sleep => {
                        tracing::warn!(exec_id = %exec_id_output, "exec idle timeout");
                        let _ = tx_out
                            .send(Err(Status::deadline_exceeded("exec idle timeout (600s)")))
                            .await;
                        break;
                    }
                }
            }
        });

        let docker_input = self.docker.clone();
        let exec_id_input = exec_id.clone();

        // Task (a): client input → Docker
        tokio::spawn(async move {
            loop {
                match in_stream.message().await {
                    Ok(Some(frame)) => {
                        match frame.payload {
                            Some(exec_frame::Payload::Stdin(bytes)) => {
                                if input.write_all(&bytes).await.is_err() {
                                    break;
                                }
                            }
                            Some(exec_frame::Payload::Resize(r)) => {
                                let _ = docker_input
                                    .resize_exec(
                                        &exec_id_input,
                                        ResizeExecOptions {
                                            height: r.rows as u16,
                                            width: r.cols as u16,
                                        },
                                    )
                                    .await;
                            }
                            // Other client frames (start sent twice, etc.) are ignored.
                            _ => {}
                        }
                    }
                    Ok(None) => {
                        // Client closed its half — abort output task.
                        output_task.abort();
                        break;
                    }
                    Err(e) => {
                        tracing::warn!(error = %e, exec_id = %exec_id_input, "exec input stream error");
                        output_task.abort();
                        break;
                    }
                }
            }
        });

        tracing::info!(container_id = %container_id, exec_id = %exec_id, "exec session established");
        Ok(Response::new(ReceiverStream::new(rx)))
    }

    // ── ListContainerFiles ──────────────────────────────────────────────────
    //
    // Lists the immediate children of `path` inside the container.
    // See `container_files` for the command and its parser.

    async fn list_container_files(
        &self,
        request: Request<ListContainerFilesRequest>,
    ) -> Result<Response<ListContainerFilesResponse>, Status> {
        let req = request.into_inner();
        self.validator
            .validate_list_container_files(&req)
            .map_err(|e| *e)?;
        audit("list_container_files", &req.container_id, Ok(()));
        self.ensure_workload_container(&req.container_id).await?;

        let path = if req.path.is_empty() {
            "/".to_string()
        } else {
            req.path.clone()
        };

        // Refuse to list a symlink at the top level — prevents an attacker
        // who controls the container from luring the API into traversing a
        // symlink that points outside the expected directory tree.
        // `test -L` returns 0 when the path is a symlink.
        let symlink_check = vec!["test", "-L", path.as_str()];
        let (_, link_exit) =
            exec_capture(&self.docker, &req.container_id, symlink_check, None).await?;
        if link_exit == 0 {
            return Ok(Response::new(ListContainerFilesResponse {
                path,
                entries: Vec::new(),
                error: "path_is_symlink".to_string(),
            }));
        }

        let cmd = container_files::list_command(&path);
        let (stdout, exit_code) = exec_capture(&self.docker, &req.container_id, cmd, None).await?;
        let mut entries = container_files::parse_entries(&path, &stdout);

        // An entry that vanishes during the listing (/proc) also fails the
        // command, so report an error only when nothing could be read.
        if exit_code != 0 && entries.is_empty() {
            return Ok(Response::new(ListContainerFilesResponse {
                path,
                entries,
                error: format!("find exited {exit_code}"),
            }));
        }
        entries.retain(|entry| req.show_hidden || !entry.name.starts_with('.'));

        // Sort: directories first, then alphabetic.
        entries.sort_by(|a, b| match (a.is_dir, b.is_dir) {
            (true, false) => std::cmp::Ordering::Less,
            (false, true) => std::cmp::Ordering::Greater,
            _ => a.name.cmp(&b.name),
        });

        // Cap to 5000 entries to avoid pathological dirs flooding the wire.
        if entries.len() > 5000 {
            entries.truncate(5000);
        }

        Ok(Response::new(ListContainerFilesResponse {
            path,
            entries,
            error: String::new(),
        }))
    }

    // ── ReadContainerFile ───────────────────────────────────────────────────
    //
    // Reads up to `max_bytes` from `path` inside the container. We do two
    // separate execs (stat + head) so we can report the true file size even
    // when the response is truncated.

    async fn read_container_file(
        &self,
        request: Request<ReadContainerFileRequest>,
    ) -> Result<Response<ReadContainerFileResponse>, Status> {
        let req = request.into_inner();
        self.validator
            .validate_read_container_file(&req)
            .map_err(|e| *e)?;
        audit("read_container_file", &req.container_id, Ok(()));
        self.ensure_workload_container(&req.container_id).await?;

        const DEFAULT_MAX_BYTES: u64 = 256 * 1024;
        const HARD_CAP_BYTES: u64 = 1024 * 1024;
        // Tar header (512) + payload cap + padding. Stops a huge file from
        // filling the agent heap while still covering HARD_CAP_BYTES.
        const ARCHIVE_CAP: usize = (HARD_CAP_BYTES as usize) + 64 * 1024;
        let max_bytes = if req.max_bytes == 0 {
            DEFAULT_MAX_BYTES
        } else {
            req.max_bytes.min(HARD_CAP_BYTES)
        };

        // Docker's archive API lstat()s the final path element, so a symlink
        // is returned as a symlink entry rather than the target. That closes
        // the previous stat-then-head TOCTOU.
        let mut stream = self.docker.download_from_container(
            &req.container_id,
            Some(DownloadFromContainerOptions {
                path: req.path.clone(),
            }),
        );
        let mut tar_bytes = Vec::new();
        while let Some(chunk) = stream.next().await {
            match chunk {
                Ok(chunk) => {
                    if tar_bytes.len().saturating_add(chunk.len()) > ARCHIVE_CAP {
                        let remaining = ARCHIVE_CAP.saturating_sub(tar_bytes.len());
                        tar_bytes.extend_from_slice(&chunk[..remaining]);
                        break;
                    }
                    tar_bytes.extend_from_slice(&chunk);
                }
                Err(bollard::errors::Error::DockerResponseServerError {
                    status_code: 404, ..
                }) => {
                    return Ok(Response::new(ReadContainerFileResponse {
                        content: Vec::new(),
                        total_size: 0,
                        truncated: false,
                        is_binary: false,
                        error: "not_found_or_unreadable".to_string(),
                    }));
                }
                Err(e) => return Err(bollard_err("download_from_container", e)),
            }
        }

        match container_files::read_regular_file_from_archive(&tar_bytes, max_bytes) {
            container_files::ArchiveRead::Symlink => Ok(Response::new(ReadContainerFileResponse {
                content: Vec::new(),
                total_size: 0,
                truncated: false,
                is_binary: false,
                error: "path_is_symlink".to_string(),
            })),
            container_files::ArchiveRead::NotRegular | container_files::ArchiveRead::Empty => {
                Ok(Response::new(ReadContainerFileResponse {
                    content: Vec::new(),
                    total_size: 0,
                    truncated: false,
                    is_binary: false,
                    error: "not_found_or_unreadable".to_string(),
                }))
            }
            container_files::ArchiveRead::File {
                content,
                total_size,
            } => {
                let truncated = total_size > content.len() as u64;
                let is_binary = looks_like_binary(&content);
                Ok(Response::new(ReadContainerFileResponse {
                    content,
                    total_size,
                    truncated,
                    is_binary,
                    error: String::new(),
                }))
            }
        }
    }

    // ── DumpDatabase (server-side streaming) ─────────────────────────────────

    type DumpDatabaseStream = ReceiverStream<Result<DumpChunk, Status>>;

    async fn dump_database(
        &self,
        request: Request<DumpRequest>,
    ) -> Result<Response<Self::DumpDatabaseStream>, Status> {
        // SECURITY: API must enforce ownership before invoking dump.
        let client = client_identity_from_request(&request);
        let req = request.into_inner();
        let container_id = req.container_id.clone();
        let kind = req.kind.clone();
        let age_recipient = req.age_recipient.clone();

        tracing::info!(
            container_id = %container_id,
            kind = %kind,
            encrypted = !age_recipient.is_empty(),
            "dump_database: starting"
        );

        // Validate kind
        if !["postgres", "redis", "mongo"].contains(&kind.as_str()) {
            audit_with_client(
                "dump_database",
                &container_id,
                Err("unsupported_kind"),
                &client,
            );
            return Err(Status::invalid_argument(format!(
                "unsupported db kind: {kind}"
            )));
        }

        // Validate age_recipient before it reaches the age command line.
        // See validate_age_recipient for the threat model.
        if !age_recipient.is_empty() {
            if let Err(e) = crate::validator::validate_age_recipient(&age_recipient) {
                audit_with_client("dump_database", &container_id, Err(e.message()), &client);
                return Err(*e);
            }
        }

        self.ensure_workload_container(&container_id).await?;
        audit_with_client("dump_database", &container_id, Ok(()), &client);

        let docker = self.docker.clone();
        let (tx, rx) = mpsc::channel::<Result<DumpChunk, Status>>(32);

        tokio::spawn(async move {
            // The stream must end with an error: a clean end means a complete dump.
            if let Err(e) =
                db_transfer::dump(docker, &container_id, &kind, &age_recipient, &tx).await
            {
                tracing::error!(error = %e, "database dump failed");
                let _ = tx.send(Err(Status::internal(e.to_string()))).await;
            }
        });

        Ok(Response::new(ReceiverStream::new(rx)))
    }

    // ── HostStats (Sprint 6.6) ───────────────────────────────────────────────

    async fn host_stats(
        &self,
        request: Request<HostStatsRequest>,
    ) -> Result<Response<HostStatsResponse>, Status> {
        let mut resp = self.host_sampler.snapshot().await;
        if request.into_inner().memory_breakdown {
            resp.container_memory = self.memory_split.read(&self.docker);
        }
        Ok(Response::new(resp))
    }

    // ── Swarm runtime ───────────────────────────────────────────────────────

    async fn swarm_info(
        &self,
        _request: Request<SwarmInfoRequest>,
    ) -> Result<Response<SwarmInfoResponse>, Status> {
        let info = self
            .docker
            .info()
            .await
            .map_err(|e| bollard_err("docker_info", e))?;
        Ok(Response::new(swarm_info_response(info)))
    }

    async fn swarm_ensure_single_node(
        &self,
        request: Request<SwarmEnsureSingleNodeRequest>,
    ) -> Result<Response<SwarmEnsureSingleNodeResponse>, Status> {
        let req = request.into_inner();
        let before = swarm_info_response(
            self.docker
                .info()
                .await
                .map_err(|e| bollard_err("docker_info", e))?,
        );
        if before.local_node_state == "active" && before.control_available {
            reject_unsupported_swarm_topology(&before)?;
            return Ok(Response::new(SwarmEnsureSingleNodeResponse {
                info: Some(before),
                initialized: false,
            }));
        }

        let mut payload = serde_json::json!({
            "ListenAddr": "0.0.0.0:2377",
        });
        if !req.advertise_addr.is_empty() {
            payload["AdvertiseAddr"] = serde_json::json!(req.advertise_addr);
        }

        match docker_socket_post("/v1.45/swarm/init", &payload.to_string()).await {
            Ok(_) => {}
            Err(status) if status.code() == tonic::Code::AlreadyExists => {}
            Err(status) => return Err(status),
        }

        let after = swarm_info_response(
            self.docker
                .info()
                .await
                .map_err(|e| bollard_err("docker_info", e))?,
        );
        reject_unsupported_swarm_topology(&after)?;
        Ok(Response::new(SwarmEnsureSingleNodeResponse {
            info: Some(after),
            initialized: true,
        }))
    }

    async fn service_create(
        &self,
        request: Request<ServiceCreateRequest>,
    ) -> Result<Response<ServiceCreateResponse>, Status> {
        let req = request.into_inner();
        let spec = req
            .spec
            .as_ref()
            .ok_or_else(|| Status::invalid_argument("spec is required"))?;
        self.validator
            .validate_service_create(spec)
            .map_err(|e| *e)?;
        crate::ingest::check_compose_runtime(spec.compose.as_ref())?;
        if let Some(hc) = &spec.healthcheck {
            http_probe::validate(&hc.test)?;
            http_probe::validate_mounts(
                &hc.test,
                spec.mounts.iter().map(|v| v.container_path.as_str()),
            )?;
        }
        self.ensure_image_present(&spec.image, req.registry_auth.clone())
            .await?;
        prepare_service_storage(&self.docker, spec).await?;
        let mut service = build_swarm_service_spec(spec);
        if spec
            .healthcheck
            .as_ref()
            .is_some_and(|hc| http_probe::is_managed(&hc.test))
        {
            let volume = http_probe::ensure(&self.docker, &spec.image).await?;
            http_probe::attach_service(&mut service, &volume);
            http_probe::remember_service_healthcheck(&mut service);
        }
        let credentials = registry_credentials(req.registry_auth.as_ref());
        let _network =
            stack_network::ensure(&self.docker, spec.compose.as_ref(), "overlay").await?;
        let created = self
            .docker
            .create_service(service, credentials)
            .await
            .map_err(|e| bollard_err("create_service", e))?;
        Ok(Response::new(ServiceCreateResponse {
            service_id: created.id.unwrap_or_default(),
            compose_applied: spec.compose.is_some(),
        }))
    }

    async fn service_update_image(
        &self,
        request: Request<ServiceUpdateImageRequest>,
    ) -> Result<Response<ServiceUpdateImageResponse>, Status> {
        let req = request.into_inner();
        self.validator
            .validate_service_update_image(&req)
            .map_err(|e| *e)?;
        if let Some(spec) = req.spec.as_ref() {
            crate::ingest::check_compose_runtime(spec.compose.as_ref())?;
        }

        let current = self
            .docker
            .inspect_service(
                &req.service_name,
                Some(InspectServiceOptions {
                    insert_defaults: true,
                }),
            )
            .await
            .map_err(|e| bollard_err("inspect_service", e))?;
        let version = service_version(current.version)?;
        let spec = if let Some(next_spec) = req.spec.as_ref() {
            if let Some(hc) = &next_spec.healthcheck {
                http_probe::validate(&hc.test)?;
                http_probe::validate_mounts(
                    &hc.test,
                    next_spec.mounts.iter().map(|v| v.container_path.as_str()),
                )?;
            }
            self.ensure_image_present(&next_spec.image, req.registry_auth.clone())
                .await?;
            prepare_service_storage(&self.docker, next_spec).await?;
            stack_network::ensure(&self.docker, next_spec.compose.as_ref(), "overlay").await?;
            let mut spec = build_swarm_service_spec(next_spec);
            if next_spec
                .healthcheck
                .as_ref()
                .is_some_and(|hc| http_probe::is_managed(&hc.test))
            {
                let volume = http_probe::ensure(&self.docker, &next_spec.image).await?;
                http_probe::attach_service(&mut spec, &volume);
                http_probe::remember_service_healthcheck(&mut spec);
            }
            spec
        } else {
            let mut spec = current.spec.unwrap_or_default();
            http_probe::restore_service_healthcheck(&mut spec)?;
            if let Some(mode) = spec.mode.as_mut() {
                if let Some(replicated) = mode.replicated.as_mut() {
                    replicated.replicas = Some(req.replicas.max(1) as i64);
                }
            }
            if let Some(task) = spec.task_template.as_mut() {
                if let Some(container) = task.container_spec.as_mut() {
                    container.image = Some(req.image.clone());
                }
            }
            spec.update_config = Some(ServiceSpecUpdateConfig {
                parallelism: Some(req.update_parallelism.max(1) as i64),
                delay: healthcheck_nanos(req.update_delay_seconds as i64),
                monitor: healthcheck_nanos(req.update_monitor_seconds as i64),
                failure_action: Some(swarm_failure_action(&req.failure_action)),
                order: Some(swarm_update_order(&req.update_order)),
                max_failure_ratio: Some(0.0),
            });
            spec
        };

        let updated = self
            .docker
            .update_service(
                &req.service_name,
                spec,
                UpdateServiceOptions {
                    version,
                    ..Default::default()
                },
                registry_credentials(req.registry_auth.as_ref()),
            )
            .await
            .map_err(|e| bollard_err("update_service", e))?;
        Ok(Response::new(ServiceUpdateImageResponse {
            warning: updated.warnings.unwrap_or_default().join("\n"),
        }))
    }

    async fn service_scale(
        &self,
        request: Request<ServiceScaleRequest>,
    ) -> Result<Response<ServiceScaleResponse>, Status> {
        let req = request.into_inner();
        self.validator
            .validate_service_scale(&req)
            .map_err(|e| *e)?;
        // Writing Docker's inspection defaults back into the task template
        // triggers a rolling update of existing replicas during a scale.
        let current = self
            .docker
            .inspect_service(
                &req.service_name,
                Some(InspectServiceOptions {
                    insert_defaults: false,
                }),
            )
            .await
            .map_err(|e| bollard_err("inspect_service", e))?;
        let version = service_version(current.version)?;
        let mut spec = current.spec.unwrap_or_default();
        http_probe::restore_service_healthcheck(&mut spec)?;
        if let Some(mode) = spec.mode.as_mut() {
            if let Some(replicated) = mode.replicated.as_mut() {
                replicated.replicas = Some(req.replicas.max(1) as i64);
            }
        }
        self.docker
            .update_service(&req.service_name, spec, current_spec_update(version), None)
            .await
            .map_err(|e| bollard_err("update_service", e))?;
        Ok(Response::new(ServiceScaleResponse {}))
    }

    async fn service_rollback(
        &self,
        request: Request<ServiceRollbackRequest>,
    ) -> Result<Response<ServiceRollbackResponse>, Status> {
        let req = request.into_inner();
        self.validator
            .validate_service_rollback(&req)
            .map_err(|e| *e)?;
        let current = self
            .docker
            .inspect_service(
                &req.service_name,
                Some(InspectServiceOptions {
                    insert_defaults: true,
                }),
            )
            .await
            .map_err(|e| bollard_err("inspect_service", e))?;
        let version = service_version(current.version)?;
        self.docker
            .update_service(
                &req.service_name,
                current.spec.unwrap_or_default(),
                UpdateServiceOptions {
                    version,
                    registry_auth_from: "previous-spec".to_owned(),
                    rollback: Some("previous".to_owned()),
                },
                None,
            )
            .await
            .map_err(|e| bollard_err("rollback_service", e))?;
        Ok(Response::new(ServiceRollbackResponse {}))
    }

    async fn service_remove(
        &self,
        request: Request<ServiceRemoveRequest>,
    ) -> Result<Response<ServiceRemoveResponse>, Status> {
        let req = request.into_inner();
        self.validator
            .validate_service_remove(&req)
            .map_err(|e| *e)?;
        match self.docker.delete_service(&req.service_name).await {
            Ok(()) => {
                stack_network::release(&self.docker);
                Ok(Response::new(ServiceRemoveResponse {}))
            }
            Err(e) => {
                let status = bollard_err("delete_service", e);
                if status.code() == tonic::Code::NotFound {
                    Ok(Response::new(ServiceRemoveResponse {}))
                } else {
                    Err(status)
                }
            }
        }
    }

    async fn service_purge(
        &self,
        request: Request<ServicePurgeRequest>,
    ) -> Result<Response<ServicePurgeResponse>, Status> {
        let req = request.into_inner();
        self.validator
            .validate_service_purge(&req)
            .map_err(|e| *e)?;
        let result = purge::run(&self.docker, &req).await;
        audit(
            "service_purge",
            if req.database_id.is_empty() {
                &req.service_id
            } else {
                &req.database_id
            },
            result.as_ref().map(|_| ()).map_err(|e| e.message()),
        );
        Ok(Response::new(ServicePurgeResponse {
            removed_images: result?,
        }))
    }

    async fn app_purge(
        &self,
        request: Request<AppPurgeRequest>,
    ) -> Result<Response<AppPurgeResponse>, Status> {
        let req = request.into_inner();
        let targets = self.validator.resolve_app_purge(&req).map_err(|e| *e)?;
        let result = purge::run_app(&self.docker, &targets).await;
        audit(
            "app_purge",
            &req.app_id,
            result.as_ref().map(|_| ()).map_err(|e| e.message()),
        );
        result?;
        Ok(Response::new(AppPurgeResponse {}))
    }

    async fn list_service_tasks(
        &self,
        request: Request<ListServiceTasksRequest>,
    ) -> Result<Response<ListServiceTasksResponse>, Status> {
        let req = request.into_inner();
        self.validator
            .validate_list_service_tasks(&req)
            .map_err(|e| *e)?;
        let swarm = self
            .docker
            .info()
            .await
            .map(swarm_info_response)
            .map_err(|e| bollard_err("info", e))?;
        validate_swarm_task_inspection_topology(&swarm)?;
        // Read manager tasks, including rejected tasks with no container. Container
        // timestamps cannot identify the desired spec during start-first updates.
        let client = reqwest::Client::builder()
            .unix_socket("/var/run/docker.sock")
            .timeout(std::time::Duration::from_secs(10))
            .build()
            .map_err(|e| Status::internal(format!("docker task client: {e}")))?;
        // Do not insert defaults: compare the stored TaskTemplate with Task.Spec.
        let service = docker_swarm_json(client.get(format!(
            "http://localhost/v1.45/services/{}?insertDefaults=false",
            req.service_name
        )))
        .await?;
        let service_id = service["ID"]
            .as_str()
            .ok_or_else(|| Status::internal("swarm service ID missing"))?;
        let template = service.pointer("/Spec/TaskTemplate");
        let filters = serde_json::json!({ "service": [service_id] }).to_string();
        let response = docker_swarm_json(
            client
                .get("http://localhost/v1.45/tasks")
                .query(&[("filters", filters)]),
        )
        .await?;
        let raw_tasks = response
            .as_array()
            .ok_or_else(|| Status::internal("swarm tasks are not an array"))?;
        // Inspect once per snapshot, after the overlay exists locally. Do not
        // treat an old slot still present in the VIP as proof of the new one.
        let overlay = app_overlay_target(&service);
        let network = match overlay {
            Some(id) if raw_tasks.iter().any(|t| t["Status"]["State"] == "running") => {
                let info = docker_swarm_json(client.get(format!(
                    "http://localhost/v1.45/networks/{id}?verbose=true&scope=swarm"
                )))
                .await?;
                Some(info)
            }
            _ => None,
        };
        let network = network.as_ref();
        let mut manager_tasks = raw_tasks
            .iter()
            .map(|raw| {
                let task: bollard::models::Task = serde_json::from_value(raw.clone())
                    .map_err(|e| Status::internal(format!("decode swarm task: {e}")))?;
                let binding = overlay.map(|_| {
                    if raw["Status"]["State"] != "running" {
                        return "pending";
                    }
                    let id = raw["Status"]["ContainerStatus"]["ContainerID"].as_str();
                    match (network, id) {
                        (Some(info), Some(id)) => app_service_binding(info, &req.service_name, id),
                        _ => "pending",
                    }
                });
                Ok((task, task_matches_service_spec(raw, template), binding))
            })
            .collect::<Result<Vec<_>, Status>>()?;
        // Keep the most recent failure first for rollout diagnostics.
        manager_tasks.sort_by(|a, b| b.0.created_at.cmp(&a.0.created_at));
        if !req.include_history.unwrap_or(false) {
            // Preserve the latest-per-slot view used by Compose dependency waits.
            let mut slots = std::collections::HashSet::new();
            manager_tasks.retain(|(task, _, _)| slots.insert(task.slot.unwrap_or(0)));
        }
        let service_name = &req.service_name;
        let tasks = futures::future::join_all(manager_tasks.into_iter().map(
            |(task, matches_service_spec, binding)| async move {
                let status = task.status.as_ref();
                let container_id = status
                    .and_then(|status| status.container_status.as_ref())
                    .and_then(|container| container.container_id.clone())
                    .unwrap_or_default();
                let state = if container_id.is_empty() {
                    None
                } else {
                    self.docker
                        .inspect_container(&container_id, None)
                        .await
                        .ok()
                        .and_then(|info| info.state)
                };
                let running = state.as_ref().and_then(|state| state.status.as_ref())
                    == Some(&bollard::models::ContainerStateStatusEnum::RUNNING);
                let health_status = state
                    .as_ref()
                    .and_then(|state| state.health.as_ref())
                    .and_then(|health| health.status.as_ref())
                    .map(ToString::to_string)
                    .unwrap_or_else(|| "none".to_string());
                let health_output = state
                    .as_ref()
                    .and_then(|state| state.health.as_ref())
                    .and_then(|health| health.log.as_ref())
                    .and_then(|logs| logs.last())
                    .and_then(|log| log.output.as_deref())
                    .unwrap_or_default();
                let task_error = status
                    .and_then(|status| status.err.as_deref())
                    .unwrap_or_default();
                let error = [
                    task_error,
                    if health_status == "healthy" {
                        ""
                    } else {
                        health_output
                    },
                ]
                .into_iter()
                .filter(|part| !part.is_empty())
                .collect::<Vec<_>>()
                .join("; ");
                let state_name = state
                    .as_ref()
                    .and_then(|state| state.status.as_ref())
                    .map(ToString::to_string)
                    .unwrap_or_else(|| {
                        status
                            .and_then(|status| status.state.as_ref())
                            .map(ToString::to_string)
                            .unwrap_or_default()
                    });
                SwarmTaskSnapshot {
                    id: task.id.clone().unwrap_or_default(),
                    service_name: service_name.clone(),
                    container_id,
                    slot: task.slot.unwrap_or(0) as u32,
                    image: task
                        .spec
                        .as_ref()
                        .and_then(|spec| spec.container_spec.as_ref())
                        .and_then(|container| container.image.clone())
                        .unwrap_or_default(),
                    desired_state: task
                        .desired_state
                        .as_ref()
                        .map(ToString::to_string)
                        .unwrap_or_default(),
                    status: state_name.clone(),
                    node_id: task.node_id.clone().unwrap_or_default(),
                    error: error.chars().take(4096).collect(),
                    running: Some(running),
                    exit_code: Some(
                        state
                            .as_ref()
                            .and_then(|state| state.exit_code)
                            .map(|code| code as i32)
                            .unwrap_or(-1),
                    ),
                    health_status: Some(health_status),
                    state: Some(state_name),
                    matches_service_spec: Some(matches_service_spec),
                    service_binding: binding.filter(|_| running).map(str::to_string),
                }
            },
        ))
        .await;
        Ok(Response::new(ListServiceTasksResponse {
            tasks,
            update_state: Some(
                service
                    .pointer("/UpdateStatus/State")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or_default()
                    .to_string(),
            ),
            update_message: Some(
                service
                    .pointer("/UpdateStatus/Message")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or_default()
                    .to_string(),
            ),
        }))
    }

    // ── RestoreDatabase (client-side streaming) ──────────────────────────────

    async fn restore_database(
        &self,
        request: Request<tonic::Streaming<RestoreChunk>>,
    ) -> Result<Response<RestoreResult>, Status> {
        let mut stream = request.into_inner();

        // First message must be a header
        let first = stream
            .message()
            .await
            .map_err(|_| Status::internal("restore header read failed"))?
            .ok_or_else(|| Status::invalid_argument("empty restore stream — header missing"))?;

        let header = match first.payload {
            Some(restore_chunk::Payload::Header(h)) => h,
            _ => return Err(Status::invalid_argument("first chunk must be a header")),
        };

        let container_id = header.container_id;
        let kind = header.kind;
        let identity = zeroize::Zeroizing::new(header.age_identity);

        tracing::info!(
            container_id = %container_id,
            kind = %kind,
            encrypted = !identity.is_empty(),
            "restore_database: starting"
        );

        if !["postgres", "redis", "mongo"].contains(&kind.as_str()) {
            return Err(Status::invalid_argument(format!(
                "unsupported db kind: {kind}"
            )));
        }

        self.ensure_workload_container(&container_id).await?;

        match db_transfer::restore(self.docker.clone(), &container_id, &kind, &identity, stream)
            .await
        {
            Ok(()) => Ok(Response::new(RestoreResult {
                ok: true,
                error: String::new(),
            })),
            Err(e) => Ok(Response::new(RestoreResult {
                ok: false,
                error: e.to_string(),
            })),
        }
    }

    // ── SignAuditEntry ──────────────────────────────────────────────────────

    async fn sign_audit_entry(
        &self,
        request: Request<SignAuditEntryRequest>,
    ) -> Result<Response<SignAuditEntryResponse>, Status> {
        let req = request.into_inner();
        let (signature, key_id) = self.audit_signer.sign(&req.canonical_payload);
        Ok(Response::new(SignAuditEntryResponse {
            signature: signature.to_bytes().to_vec(),
            key_id,
        }))
    }

    // ── GetAuditPubkey ──────────────────────────────────────────────────────

    async fn get_audit_pubkey(
        &self,
        _request: Request<GetAuditPubkeyRequest>,
    ) -> Result<Response<GetAuditPubkeyResponse>, Status> {
        // NOTE: The `key_id` field in the request is ignored for v1.0 — only a
        // single active key is supported. When key rotation is implemented, this
        // handler will use the `key_id` to return a specific historical key.
        let (pubkey, key_id) = self.audit_signer.pubkey();
        Ok(Response::new(GetAuditPubkeyResponse { pubkey, key_id }))
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// Private helpers
// ─────────────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────────────────
// HostStats handler — délègue à crate::host_stats
// ─────────────────────────────────────────────────────────────────────────────

// Note: implémenté dans le bloc impl Agent for AgentService via la méthode
// host_stats ci-dessous (Sprint 6.6).

// Caps the amount of stdout an `exec_capture` invocation will buffer in memory.
// 2 MiB is enough for our use cases (file listings, file reads up to 1 MiB)
// and prevents pathological captures from blowing the agent's heap.
const EXEC_CAPTURE_OUTPUT_CAP: usize = 2 * 1024 * 1024;

/// Run a command inside a container and collect its full stdout.
///
/// `cmd` is passed directly to Docker exec — no shell is spawned, so callers
/// don't need to worry about shell-quoting their arguments.
async fn exec_capture(
    docker: &bollard::Docker,
    container_id: &str,
    cmd: Vec<&str>,
    timeout_secs: Option<u64>,
) -> Result<(Vec<u8>, i64), Status> {
    let exec_id = docker
        .create_exec(
            container_id,
            CreateExecOptions {
                attach_stdout: Some(true),
                attach_stderr: Some(true),
                tty: Some(false),
                cmd: Some(cmd),
                ..Default::default()
            },
        )
        .await
        .map_err(|e| bollard_err("create_exec", e))?
        .id;

    let attached = docker
        .start_exec(
            &exec_id,
            Some(StartExecOptions {
                detach: false,
                tty: false,
                ..Default::default()
            }),
        )
        .await
        .map_err(|e| bollard_err("start_exec", e))?;

    let mut output = match attached {
        StartExecResults::Attached { output, .. } => output,
        StartExecResults::Detached => {
            return Err(Status::internal("exec returned detached — unexpected"));
        }
    };

    let mut stdout: Vec<u8> = Vec::new();
    let drain = async {
        while let Some(msg) = output.next().await {
            match msg {
                Ok(bollard::container::LogOutput::StdOut { message }) => {
                    if stdout.len() + message.len() > EXEC_CAPTURE_OUTPUT_CAP {
                        let remaining = EXEC_CAPTURE_OUTPUT_CAP.saturating_sub(stdout.len());
                        stdout.extend_from_slice(&message[..remaining]);
                        break;
                    }
                    stdout.extend_from_slice(&message);
                }
                // stderr / stdin / console frames are dropped — we only want stdout.
                Ok(_) => {}
                Err(e) => return Err(bollard_err("exec_capture_drain", e)),
            }
        }
        Ok::<(), Status>(())
    };
    let timeout = Duration::from_secs(timeout_secs.unwrap_or(30));
    tokio::time::timeout(timeout, drain)
        .await
        .map_err(|_| Status::deadline_exceeded("exec_capture timeout"))??;

    let inspected = docker
        .inspect_exec(&exec_id)
        .await
        .map_err(|e| bollard_err("inspect_exec", e))?;
    let exit_code = inspected.exit_code.unwrap_or(-1);

    Ok((stdout, exit_code))
}

/// Heuristic: classify a byte slice as binary if it contains a NUL byte in the
/// first 8 KiB. Cheap, predictable, and consistent with what `grep -I` does.
fn looks_like_binary(bytes: &[u8]) -> bool {
    let head = &bytes[..bytes.len().min(8 * 1024)];
    head.contains(&0u8)
}

/// Build an in-memory tar containing the Dockerfile and context files.
///
/// The tar layout:
///   Dockerfile    ← from `req.dockerfile` bytes
///   <path>        ← for each entry in `req.context`
fn build_tar_context(req: &ImageBuildRequest) -> Result<Vec<u8>, std::io::Error> {
    let buf = Vec::new();
    let mut ar = tar::Builder::new(buf);

    // Write Dockerfile
    {
        let dockerfile_bytes = &req.dockerfile;
        let mut header = tar::Header::new_gnu();
        header.set_path("Dockerfile")?;
        header.set_size(dockerfile_bytes.len() as u64);
        header.set_mode(0o644);
        header.set_cksum();
        ar.append(&header, dockerfile_bytes.as_slice())?;
    }

    // Write context files
    for (path, content) in &req.context {
        let mut header = tar::Header::new_gnu();
        header.set_path(path)?;
        header.set_size(content.len() as u64);
        header.set_mode(0o644);
        header.set_cksum();
        ar.append(&header, content.as_slice())?;
    }

    ar.into_inner()
        .map_err(|e| std::io::Error::other(format!("tar finalise error: {e}")))
}

#[cfg(test)]
mod sec02_tests {
    use std::collections::HashMap;

    use bollard::models::{ContainerSummary, DistributionInspect, PushImageInfo};

    use super::{
        is_ploydok_registry_container, repository_image_references, split_image_tag,
        validate_distribution_digest, validate_push_frame,
    };

    #[test]
    fn repository_cleanup_selects_only_exact_references_and_deduplicates() {
        let references = [
            "registry:5000/app-demo:old",
            "registry:5000/app-demo:new",
            "registry:5000/app-demo:new",
            "registry:5000/app-demo@sha256:abc",
            "registry:5000/app-demo-other:latest",
            "registry:5000/preview-app-demo:latest",
            "registry:5000/ploydok-api:latest",
            "docker.io/library/postgres:16",
            "127.0.0.1:5000/app-demo:latest",
            "<none>:<none>",
        ];
        assert_eq!(
            repository_image_references(
                "registry:5000/app-demo",
                references.into_iter().map(String::from)
            ),
            vec![
                "registry:5000/app-demo:new",
                "registry:5000/app-demo:old",
                "registry:5000/app-demo@sha256:abc",
            ]
        );
    }

    #[test]
    fn exact_tag_digest_comes_from_distribution_after_real_aux_frame() {
        let hash = "b".repeat(64);
        let raw_push_frame = format!(
            r#"{{"status":"Pushed","aux":{{"Tag":"build-42","Digest":"sha256:{hash}","Size":1234}}}}"#
        );
        let push_info: PushImageInfo =
            serde_json::from_str(&raw_push_frame).expect("real Docker push frame");
        validate_push_frame(push_info).expect("successful push frame");

        let exact_reference = "127.0.0.1:5000/app-demo:build-42";
        assert_eq!(
            split_image_tag(exact_reference),
            ("127.0.0.1:5000/app-demo", "build-42")
        );
        let distribution_json = format!(
            r#"{{"Descriptor":{{"mediaType":"application/vnd.oci.image.manifest.v1+json","digest":"sha256:{hash}","size":1234}},"Platforms":[]}}"#
        );
        let inspect: DistributionInspect =
            serde_json::from_str(&distribution_json).expect("distribution response");
        assert_eq!(
            validate_distribution_digest(exact_reference, inspect.descriptor.digest)
                .expect("valid exact-tag digest"),
            format!("sha256:{hash}")
        );
    }

    #[test]
    fn embedded_push_error_fails_before_distribution_lookup() {
        let error = validate_push_frame(PushImageInfo {
            error_detail: Some(bollard::models::ErrorDetail {
                message: Some("registry denied the push".to_string()),
                ..Default::default()
            }),
            ..Default::default()
        })
        .expect_err("embedded registry error must fail");
        assert!(error.message().contains("registry denied"));
    }

    #[test]
    fn registry_gc_requires_the_exact_ploydok_container_identity() {
        let mut labels = HashMap::new();
        labels.insert(
            "com.docker.swarm.service.name".to_string(),
            "ploydok_registry".to_string(),
        );
        let managed = ContainerSummary {
            image: Some("registry:2".to_string()),
            labels: Some(labels),
            ..Default::default()
        };
        assert!(is_ploydok_registry_container(&managed));

        let unrelated = ContainerSummary {
            image: Some("registry:2".to_string()),
            labels: Some(HashMap::from([(
                "com.docker.compose.project".to_string(),
                "unrelated".to_string(),
            )])),
            ..Default::default()
        };
        assert!(!is_ploydok_registry_container(&unrelated));
    }
}

#[cfg(test)]
mod swarm_topology_tests {
    use super::{
        reject_unsupported_swarm_topology, validate_swarm_task_inspection_topology,
        SwarmInfoResponse,
    };

    fn swarm_info(state: &str, control: bool, nodes: i64) -> SwarmInfoResponse {
        SwarmInfoResponse {
            local_node_state: state.to_string(),
            control_available: control,
            node_id: String::new(),
            node_addr: String::new(),
            nodes,
            managers: 0,
            error: String::new(),
        }
    }

    #[test]
    fn swarm_ensure_accepts_inactive_daemon() {
        assert!(reject_unsupported_swarm_topology(&swarm_info("inactive", false, 0)).is_ok());
    }

    #[test]
    fn swarm_ensure_accepts_single_node() {
        assert!(reject_unsupported_swarm_topology(&swarm_info("active", true, 1)).is_ok());
    }

    #[test]
    fn swarm_ensure_rejects_multi_node() {
        let error = reject_unsupported_swarm_topology(&swarm_info("active", true, 3))
            .expect_err("multi-node must fail closed");
        assert_eq!(error.code(), tonic::Code::FailedPrecondition);
        assert!(error.message().contains("exactly one Swarm node"));
    }

    #[test]
    fn swarm_ensure_rejects_active_unverified_node_count() {
        let error = reject_unsupported_swarm_topology(&swarm_info("active", true, 0))
            .expect_err("unverifiable topology must fail closed");
        assert!(error.message().contains("unverifiable topology"));
    }

    #[test]
    fn task_inspection_accepts_only_an_active_single_node_manager() {
        assert!(validate_swarm_task_inspection_topology(&swarm_info("active", true, 1)).is_ok());
    }

    #[test]
    fn task_inspection_rejects_multinode_cluster() {
        let error = validate_swarm_task_inspection_topology(&swarm_info("active", true, 2))
            .expect_err("cluster-wide health is unavailable on multiple nodes");
        assert_eq!(error.code(), tonic::Code::FailedPrecondition);
        assert!(error.message().contains("dependency tasks"));
    }

    #[test]
    fn task_inspection_rejects_unknown_or_inactive_topology() {
        for info in [
            swarm_info("inactive", false, 0),
            swarm_info("unknown", false, 0),
        ] {
            let error = validate_swarm_task_inspection_topology(&info)
                .expect_err("dependency inspection must fail closed");
            assert_eq!(error.code(), tonic::Code::FailedPrecondition);
            assert!(error.message().contains("active single-node manager"));
        }
    }
}

#[cfg(test)]
mod swarm_restart_policy_tests {
    use bollard::models::TaskSpecRestartPolicyConditionEnum;
    use ploydok_proto::agent::SwarmServiceSpec;

    use super::build_swarm_service_spec;

    #[test]
    fn only_standalone_apps_opt_in_to_docker_signal_forwarding() {
        let init = |labels| {
            build_swarm_service_spec(&SwarmServiceSpec {
                labels,
                ..Default::default()
            })
            .task_template
            .unwrap()
            .container_spec
            .unwrap()
            .init
        };
        let mut labels = std::collections::HashMap::from([
            ("ploydok.kind".into(), "app".into()),
            ("ploydok.runtime".into(), "swarm".into()),
        ]);
        assert_eq!(init(labels.clone()), Some(true));
        labels.insert("ploydok.volume_root".into(), "/volumes/compose".into());
        assert_eq!(init(labels), None);
        assert_eq!(
            init([("ploydok.kind".into(), "database".into())].into()),
            None
        );
        assert_eq!(init(Default::default()), None);
    }

    #[test]
    fn service_logs_are_rotated() {
        let driver = build_swarm_service_spec(&SwarmServiceSpec::default())
            .task_template
            .and_then(|task| task.log_driver)
            .expect("log driver");
        assert_eq!(driver.name.as_deref(), Some("json-file"));
        assert_eq!(driver.options.unwrap()["max-size"], "10m");
    }

    fn restart_condition(value: &str) -> TaskSpecRestartPolicyConditionEnum {
        build_swarm_service_spec(&SwarmServiceSpec {
            name: "ploydok-app-test".to_string(),
            image: "alpine:3.20".to_string(),
            restart_condition: value.to_string(),
            ..Default::default()
        })
        .task_template
        .and_then(|task| task.restart_policy)
        .and_then(|policy| policy.condition)
        .expect("Swarm task must carry the requested restart condition")
    }

    #[test]
    fn maps_none_for_one_shot_compose_dependencies() {
        assert_eq!(
            restart_condition("none"),
            TaskSpecRestartPolicyConditionEnum::NONE
        );
    }

    #[test]
    fn maps_on_failure_for_retryable_compose_dependencies() {
        assert_eq!(
            restart_condition("on-failure"),
            TaskSpecRestartPolicyConditionEnum::ON_FAILURE
        );
    }
}

#[cfg(test)]
mod cold_image_tests {
    use super::*;
    use crate::validator::PermissiveValidator;
    use tokio::net::TcpListener;

    // Script Docker HTTP responses without using a real daemon or pulling images.
    async fn mock_docker(
        replies: Vec<(&'static str, u16, &'static str)>,
    ) -> (AgentService, tokio::task::JoinHandle<()>, tempfile::TempDir) {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind mock");
        let address = listener.local_addr().expect("address");
        let server = tokio::spawn(async move {
            for (path, status, body) in replies {
                let (mut socket, _) = listener.accept().await.expect("accept");
                let mut request = Vec::new();
                loop {
                    let mut buf = [0; 4096];
                    let n = socket.read(&mut buf).await.expect("read request");
                    assert!(n > 0);
                    request.extend_from_slice(&buf[..n]);
                    let text = String::from_utf8_lossy(&request);
                    if let Some((headers, payload)) = text.split_once("\r\n\r\n") {
                        let length = headers
                            .lines()
                            .find_map(|line| {
                                line.to_ascii_lowercase()
                                    .strip_prefix("content-length:")
                                    .and_then(|v| v.trim().parse::<usize>().ok())
                            })
                            .unwrap_or(0);
                        if payload.len() >= length {
                            break;
                        }
                    }
                }
                let request = String::from_utf8_lossy(&request);
                assert!(
                    request.lines().next().expect("request line").contains(path),
                    "{request}"
                );
                socket.write_all(format!(
                    "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()
                ).as_bytes()).await.expect("reply");
            }
        });
        let docker = bollard::Docker::connect_with_http(
            &format!("http://{address}"),
            10,
            bollard::API_DEFAULT_VERSION,
        )
        .expect("mock Docker client");
        let dir = tempfile::tempdir().expect("signer directory");
        let service = AgentService {
            monitor: Monitor::new(docker.clone()),
            docker,
            validator: Arc::new(PermissiveValidator),
            audit_signer: AuditSigner::bootstrap(dir.path()).expect("signer"),
            host_sampler: crate::host_stats::HostSampler::new(),
            memory_split: Arc::default(),
            cleanup_scope: CleanupScope::Ploydok,
        };
        (service, server, dir)
    }

    /// The mock answers no request: a prune sent to Docker would fail.
    #[tokio::test]
    async fn a_shared_host_ignores_the_host_wide_prunes() {
        let (service, server, _dir) = mock_docker(vec![]).await;
        let images = service
            .image_prune(Request::new(ImagePruneRequest::default()))
            .await
            .expect("image prune");
        assert_eq!(images.into_inner().images_deleted, 0);
        let cache = service
            .build_cache_prune(Request::new(BuildCachePruneRequest::default()))
            .await
            .expect("build cache prune");
        assert_eq!(cache.into_inner().space_reclaimed_bytes, 0);
        server.await.expect("mock Docker");
    }

    #[tokio::test]
    async fn scaling_preserves_the_stored_task_template_without_docker_defaults() {
        let (service, server, _dir) = mock_docker(vec![
            (
                "/services/ploydok-app-scale?insertDefaults=false",
                200,
                r#"{"Version":{"Index":42},"Spec":{"Name":"ploydok-app-scale","Mode":{"Replicated":{"Replicas":1}},"TaskTemplate":{"ContainerSpec":{"Image":"app:1"}}}}"#,
            ),
            (
                "/services/ploydok-app-scale/update?version=42",
                200,
                r#"{"Warnings":[]}"#,
            ),
        ])
        .await;
        let result = service
            .service_scale(Request::new(ServiceScaleRequest {
                service_name: "ploydok-app-scale".into(),
                replicas: 2,
            }))
            .await;
        server.await.expect("inspect and update");
        result.expect("scale service");
    }

    #[tokio::test]
    async fn listing_right_after_start_asks_docker_instead_of_answering_empty() {
        let apps = || {
            Request::new(ListContainersRequest {
                kind_filter: "app".into(),
            })
        };
        let (service, server, _dir) = mock_docker(vec![
            ("/containers/json?", 500, r#"{"message":"docker is starting"}"#),
            ("/containers/json?", 200, r#"[{"Id":"abc","Names":["/ploydok-app-demo.1.x"],"Labels":{"ploydok.kind":"app","ploydok.app_id":"demo"},"State":"running","Status":"Up 2 seconds"}]"#),
            ("/containers/abc/json", 404, r#"{"message":"gone"}"#),
            ("/containers/abc/stats", 404, r#"{"message":"gone"}"#),
        ])
        .await;
        service
            .list_containers(apps())
            .await
            .expect_err("an unknown inventory is not an empty one");
        let listed = service
            .list_containers(apps())
            .await
            .expect("first scan")
            .into_inner();
        assert_eq!(listed.containers[0].app_id, "demo");
        // Served by the cache: the mock has no reply left.
        let cached = service.list_containers(apps()).await.expect("cache");
        assert_eq!(cached.into_inner().containers.len(), 1);
        server.await.expect("scripted requests");
    }

    #[tokio::test]
    async fn repository_removal_continues_after_conflicts_without_force_or_parent_pruning() {
        let (service, server, _dir) = mock_docker(vec![
            ("/images/json?all=true", 200, r#"[{"Id":"sha256:abc","ParentId":"","RepoTags":["registry:5000/app-demo:a","registry:5000/app-demo:b","registry:5000/app-other:shared"],"RepoDigests":[],"Created":1,"Size":1,"SharedSize":0,"Labels":{},"Containers":0}]"#),
            ("/images/registry:5000/app-demo:a?force=false&noprune=true", 409, r#"{"message":"image in use"}"#),
            ("/images/registry:5000/app-demo:b?force=false&noprune=true", 200, "[]"),
        ]).await;
        let error = service
            .image_remove(Request::new(ImageRemoveRequest {
                image: "registry:5000/app-demo".into(),
                all_tags: true,
            }))
            .await
            .expect_err("partial failure must be reported");
        assert!(error.message().contains("image in use"));
        server.await.expect("all matching references attempted");
    }

    #[tokio::test]
    async fn cold_container_pulls_before_create_for_every_database_engine() {
        for image in [
            "postgres:16-alpine",
            "mysql:8.4",
            "mariadb:11.4",
            "redis:7-alpine",
            "mongo:7",
            "ghcr.io/tursodatabase/libsql-server:v0.24.32",
        ] {
            let (service, server, _dir) = mock_docker(vec![
                ("/images/", 404, r#"{"message":"No such image"}"#),
                ("/images/create?", 200, "{\"status\":\"Pull complete\"}\n"),
                (
                    "/containers/create?",
                    201,
                    r#"{"Id":"created","Warnings":[]}"#,
                ),
            ])
            .await;
            let response = service
                .container_create(Request::new(ContainerCreateRequest {
                    name: "ploydok-db-test".into(),
                    image: image.into(),
                    ..Default::default()
                }))
                .await
                .expect("cold create");
            assert_eq!(response.into_inner().container_id, "created");
            server.await.expect("mock finished");
        }
    }

    #[tokio::test]
    async fn cached_container_does_not_pull() {
        let (service, server, _dir) = mock_docker(vec![
            ("/images/", 200, "{}"),
            (
                "/containers/create?",
                201,
                r#"{"Id":"cached","Warnings":[]}"#,
            ),
        ])
        .await;
        service
            .container_create(Request::new(ContainerCreateRequest {
                image: "redis:7-alpine".into(),
                ..Default::default()
            }))
            .await
            .expect("cached create");
        server.await.expect("mock finished");
    }

    #[tokio::test]
    async fn pull_failure_preserves_image_and_registry_error_and_stops_creation() {
        let (service, server, _dir) = mock_docker(vec![
            ("/images/", 404, r#"{"message":"No such image"}"#),
            (
                "/images/create?",
                200,
                "{\"errorDetail\":{\"message\":\"registry denied\"}}\n",
            ),
        ])
        .await;
        let error = service
            .container_create(Request::new(ContainerCreateRequest {
                image: "redis:7-alpine".into(),
                ..Default::default()
            }))
            .await
            .expect_err("pull must fail");
        assert!(error.message().contains("image_pull redis:7-alpine:"));
        assert!(error.message().contains("registry denied"), "{error}");
        server.await.expect("mock finished");
    }

    #[tokio::test]
    async fn inspect_failure_does_not_attempt_a_pull() {
        let (service, server, _dir) = mock_docker(vec![(
            "/images/",
            500,
            r#"{"message":"daemon unavailable"}"#,
        )])
        .await;
        let error = service
            .ensure_image_present("redis:7-alpine", None)
            .await
            .expect_err("inspect fails");
        assert!(error.message().contains("inspect_image"));
        server.await.expect("mock finished");
    }

    #[tokio::test]
    async fn automatic_pull_still_enforces_the_registry_allowlist() {
        let (mut service, server, _dir) =
            mock_docker(vec![("/images/", 404, r#"{"message":"No such image"}"#)]).await;
        service.validator = Arc::new(crate::validator::StrictValidator::new(
            crate::validator::ValidatorConfig::default(),
        ));
        let error = service
            .ensure_image_present("untrusted.invalid/database:latest", None)
            .await
            .expect_err("registry must be rejected before pull");
        assert_eq!(error.code(), tonic::Code::PermissionDenied);
        server.await.expect("mock finished");
    }

    #[tokio::test]
    async fn cold_swarm_service_uses_the_same_pull_path() {
        let (service, server, _dir) = mock_docker(vec![
            ("/images/", 404, r#"{"message":"No such image"}"#),
            ("/images/create?", 200, "{\"status\":\"Pull complete\"}\n"),
            (
                "/services/create",
                201,
                r#"{"ID":"service-id","Warnings":[]}"#,
            ),
        ])
        .await;
        let response = service
            .service_create(Request::new(ServiceCreateRequest {
                spec: Some(SwarmServiceSpec {
                    name: "ploydok-db-test".into(),
                    image: "postgres:16-alpine".into(),
                    ..Default::default()
                }),
                ..Default::default()
            }))
            .await
            .expect("cold Swarm create");
        assert_eq!(response.into_inner().service_id, "service-id");
        server.await.expect("mock finished");
    }
}
