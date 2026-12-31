// SPDX-License-Identifier: AGPL-3.0-only
// The zero-replica Swarm service is a deployment descriptor, not a data plane.
// Standalone overlay endpoints use manager AttachNetwork and support live joins.
use super::{bollard_err, current_spec_update, exec_capture};
use bollard::models::{
    ContainerCreateBody, EndpointSettings, HostConfig, NetworkingConfig, PortBinding,
    RestartPolicy, RestartPolicyNameEnum, ServiceSpec,
};
use bollard::query_parameters::{
    CreateContainerOptions, InspectServiceOptions, ListContainersOptions,
};
use bollard::Docker;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use tokio::sync::Mutex;
use tokio::time::{sleep, timeout, Duration};
use tonic::Status;

pub static LOCK: Mutex<()> = Mutex::const_new(());
pub const NAME: &str = "ploydok-caddy";
pub(super) const REVISION: &str = "ploydok.ingress.revision";

/// Translate the reviewed service descriptor without introducing a shared
/// workload network. Network membership is deliberately outside the revision.
pub fn runtime_config(spec: &ServiceSpec) -> Result<ContainerCreateBody, Status> {
    let task = spec
        .task_template
        .as_ref()
        .ok_or_else(|| Status::failed_precondition("ingress_task_spec_missing"))?;
    let c = task
        .container_spec
        .as_ref()
        .ok_or_else(|| Status::failed_precondition("ingress_container_spec_missing"))?;
    if c.secrets.as_ref().is_some_and(|v| !v.is_empty())
        || c.configs.as_ref().is_some_and(|v| !v.is_empty())
    {
        return Err(Status::failed_precondition(
            "ingress_requires_bind_mounted_config",
        ));
    }
    let image = c
        .image
        .clone()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| Status::failed_precondition("ingress_image_missing"))?;
    let mut ports = HashMap::new();
    for port in spec
        .endpoint_spec
        .as_ref()
        .and_then(|s| s.ports.as_ref())
        .into_iter()
        .flatten()
    {
        if port.publish_mode.map(|m| m.to_string()).as_deref() != Some("host") {
            return Err(Status::failed_precondition("ingress_requires_host_ports"));
        }
        let target = port
            .target_port
            .ok_or_else(|| Status::failed_precondition("ingress_target_port_missing"))?;
        let published = port
            .published_port
            .ok_or_else(|| Status::failed_precondition("ingress_published_port_missing"))?;
        ports.insert(
            format!(
                "{target}/{}",
                port.protocol
                    .map(|p| p.to_string())
                    .unwrap_or_else(|| "tcp".into())
            ),
            Some(vec![PortBinding {
                // Leave the binding address unset, as in the service descriptor,
                // so Docker retains its IPv4/IPv6 wildcard publishing behavior.
                host_ip: None,
                host_port: Some(published.to_string()),
            }]),
        );
    }
    let limits = task.resources.as_ref().and_then(|r| r.limits.as_ref());
    let mut config = ContainerCreateBody {
        image: Some(image),
        env: c.env.clone(),
        user: c.user.clone(),
        working_dir: c.dir.clone(),
        entrypoint: c.command.clone(),
        cmd: if c.command.is_none() && c.args.is_none() {
            Some(
                [
                    "caddy",
                    "run",
                    "--config",
                    "/etc/caddy/Caddyfile",
                    "--adapter",
                    "caddyfile",
                    "--resume",
                ]
                .map(String::from)
                .to_vec(),
            )
        } else {
            c.args.clone()
        },
        healthcheck: c.health_check.clone(),
        stop_signal: c.stop_signal.clone(),
        host_config: Some(HostConfig {
            mounts: c.mounts.clone(),
            port_bindings: Some(ports),
            restart_policy: Some(RestartPolicy {
                name: Some(RestartPolicyNameEnum::UNLESS_STOPPED),
                maximum_retry_count: None,
            }),
            readonly_rootfs: c.read_only,
            cap_add: c.capability_add.clone(),
            cap_drop: c.capability_drop.clone(),
            group_add: c.groups.clone(),
            init: c.init,
            sysctls: c.sysctls.clone(),
            nano_cpus: limits.and_then(|r| r.nano_cpus),
            memory: limits.and_then(|r| r.memory_bytes),
            pids_limit: limits.and_then(|r| r.pids),
            ..Default::default()
        }),
        labels: Some(c.labels.clone().unwrap_or_default()),
        ..Default::default()
    };
    let stable = serde_json::to_value(&config).map_err(|e| Status::internal(e.to_string()))?;
    let revision = hex::encode(Sha256::digest(stable.to_string()));
    // Outside the revision: log rotation alone never replaces a live ingress.
    if let Some(host) = config.host_config.as_mut() {
        host.log_config = Some(super::container_log_config());
    }
    let labels = config.labels.get_or_insert_with(HashMap::new);
    labels.remove("com.docker.stack.namespace");
    labels.insert("ploydok.kind".into(), "infra".into());
    labels.insert("ploydok.component".into(), "caddy".into());
    labels.insert(REVISION.into(), revision);
    Ok(config)
}

// A Caddy shutdown closes upgraded streams immediately, regardless of the
// Docker grace period. A verified ingress handoff owns all new connections.
// Leave the predecessor running and let the next reconcile tick check again.
async fn draining_predecessor(
    docker: &Docker,
    id: &str,
    target: Option<&str>,
) -> Result<bool, Status> {
    let relay = match docker
        .inspect_container("ploydok-caddy-handoff", None)
        .await
    {
        Ok(relay) => relay,
        Err(bollard::errors::Error::DockerResponseServerError {
            status_code: 404, ..
        }) => return Ok(false),
        Err(e) => return Err(bollard_err("inspect_ingress_handoff", e)),
    };
    let config = relay.config.as_ref();
    let label = |key: &str| {
        config
            .and_then(|c| c.labels.as_ref())
            .and_then(|labels| labels.get(key))
            .map(String::as_str)
    };
    if label("ploydok.ingress.predecessor") != Some(id) {
        return Ok(false);
    }
    if label("ploydok.kind") != Some("infra")
        || label("ploydok.component") != Some("caddy-handoff")
        || config.and_then(|c| c.image.as_deref()) != target
        || !relay.state.as_ref().is_some_and(|s| {
            s.running == Some(true)
                && s.health.as_ref().and_then(|h| h.status)
                    == Some(bollard::models::HealthStatusEnum::HEALTHY)
        })
    {
        return Err(Status::failed_precondition("ingress_handoff_not_ready"));
    }
    // Same inbound ESTABLISHED/SYN_RECV check as installer/ingress-handoff.
    // Never equate a failed inspection with an empty socket table.
    let (_, code) = exec_capture(
        docker,
        id,
        vec![
            "awk",
            r"FNR == 1 { tables++; next }
              $4 ~ /^(01|03)$/ && $2 ~ /:(0050|01BB)$/ { busy=1 }
              END { if (tables != 2) exit 2; exit busy ? 10 : 0 }",
            "/proc/net/tcp",
            "/proc/net/tcp6",
        ],
        Some(3),
    )
    .await?;
    match code {
        0 => Ok(false),
        10 => Ok(true),
        _ => Err(Status::failed_precondition("ingress_drain_probe_failed")),
    }
}

pub async fn reconcile_locked(docker: &Docker) -> Result<Option<String>, Status> {
    let current = match docker
        .inspect_service(
            "ploydok_caddy",
            Some(InspectServiceOptions {
                insert_defaults: false,
            }),
        )
        .await
    {
        Ok(service) => service,
        Err(bollard::errors::Error::DockerResponseServerError {
            status_code: 404 | 503,
            ..
        }) => return Ok(None),
        Err(e) => return Err(bollard_err("inspect_ingress_descriptor", e)),
    };
    let mut spec = current
        .spec
        .ok_or_else(|| Status::failed_precondition("ingress_descriptor_missing"))?;
    if spec.name.as_deref() != Some("ploydok_caddy")
        || spec
            .labels
            .as_ref()
            .and_then(|l| l.get("ploydok.component"))
            .map(String::as_str)
            != Some("caddy")
    {
        return Err(Status::permission_denied(
            "ingress_descriptor_identity_mismatch",
        ));
    }
    let mut config = runtime_config(&spec)?;
    let existing = match docker.inspect_container(NAME, None).await {
        Ok(c) => Some(c),
        Err(bollard::errors::Error::DockerResponseServerError {
            status_code: 404, ..
        }) => None,
        Err(e) => return Err(bollard_err("inspect_ingress_runtime", e)),
    };
    if let Some(c) = &existing {
        if c.config
            .as_ref()
            .and_then(|c| c.labels.as_ref())
            .and_then(|l| l.get("ploydok.component"))
            .map(String::as_str)
            != Some("caddy")
        {
            return Err(Status::permission_denied("ingress_runtime_name_in_use"));
        }
    }
    // Preflight before shutting down any ingress. The installer/upgrader pulls
    // digest-pinned images with its root registry credentials.
    docker
        .inspect_image(
            config
                .image
                .as_deref()
                .ok_or_else(|| Status::failed_precondition("ingress_image_missing"))?,
        )
        .await
        .map_err(|e| bollard_err("inspect_ingress_image", e))?;
    // All project overlays are attached before --resume reloads dynamic routes.
    // Only Caddy joins them; no project gains access to another project's plane.
    let networks = docker
        .list_networks(None)
        .await
        .map_err(|e| bollard_err("list_ingress_networks", e))?;
    let mut endpoints = HashMap::new();
    for network in &networks {
        let Some(name) = network.name.as_ref() else {
            continue;
        };
        let from_descriptor = spec
            .task_template
            .as_ref()
            .and_then(|t| t.networks.as_ref())
            .is_some_and(|ns| {
                ns.iter()
                    .any(|n| n.target == network.id || n.target == network.name)
            });
        let from_existing = existing
            .as_ref()
            .and_then(|c| c.network_settings.as_ref())
            .and_then(|n| n.networks.as_ref())
            .is_some_and(|n| n.contains_key(name));
        if from_descriptor
            || from_existing
            || (network.attachable == Some(true)
                && (name.starts_with("ploydok-swarm-proj-") || name.starts_with("ploydok-proj-")))
        {
            if network.driver.as_deref() == Some("overlay") && network.attachable != Some(true) {
                return Err(Status::failed_precondition(format!(
                    "ingress_network_not_attachable:{name}"
                )));
            }
            endpoints.insert(name.clone(), EndpointSettings::default());
        }
    }
    if endpoints.is_empty() {
        return Err(Status::failed_precondition("ingress_base_networks_missing"));
    }
    config.networking_config = Some(NetworkingConfig {
        endpoints_config: Some(endpoints),
    });
    let replicated = spec
        .mode
        .as_mut()
        .and_then(|m| m.replicated.as_mut())
        .ok_or_else(|| Status::failed_precondition("ingress_requires_replicated_descriptor"))?;
    if replicated.replicas != Some(0) {
        let version = current
            .version
            .and_then(|v| v.index)
            .ok_or_else(|| Status::failed_precondition("ingress_descriptor_version_missing"))?;
        replicated.replicas = Some(0);
        docker
            .update_service(
                "ploydok_caddy",
                spec.clone(),
                current_spec_update(i32::try_from(version).map_err(|_| {
                    Status::failed_precondition("ingress_descriptor_version_out_of_range")
                })?),
                None,
            )
            .await
            .map_err(|e| bollard_err("scale_ingress_descriptor", e))?;
    }
    // The manager owns task shutdown; never disconnect or stop a managed task.
    timeout(Duration::from_secs(30), async {
        loop {
            let tasks = docker
                .list_containers(Some(ListContainersOptions {
                    filters: Some(HashMap::from([(
                        "label".into(),
                        vec!["com.docker.swarm.service.name=ploydok_caddy".into()],
                    )])),
                    ..Default::default()
                }))
                .await
                .map_err(|e| bollard_err("list_legacy_ingress", e))?;
            if tasks.is_empty() {
                return Ok::<_, Status>(());
            }
            sleep(Duration::from_millis(200)).await;
        }
    })
    .await
    .map_err(|_| Status::failed_precondition("legacy_ingress_shutdown_pending"))??;
    let revision = config.labels.as_ref().and_then(|l| l.get(REVISION));
    if let Some(c) = &existing {
        let labels = c.config.as_ref().and_then(|c| c.labels.as_ref());
        if labels.and_then(|l| l.get(REVISION)) == revision {
            let id =
                c.id.clone()
                    .ok_or_else(|| Status::failed_precondition("ingress_runtime_id_missing"))?;
            if c.state.as_ref().and_then(|s| s.running) != Some(true) {
                docker
                    .start_container(&id, None)
                    .await
                    .map_err(|e| bollard_err("start_ingress_runtime", e))?;
            }
            return Ok(Some(id));
        }
        let id =
            c.id.as_deref()
                .ok_or_else(|| Status::failed_precondition("ingress_runtime_id_missing"))?;
        if c.state.as_ref().and_then(|s| s.running) == Some(true) {
            if draining_predecessor(docker, id, config.image.as_deref()).await? {
                return Ok(Some(id.to_owned()));
            }
            docker
                .stop_container(id, None)
                .await
                .map_err(|e| bollard_err("drain_ingress_runtime", e))?;
        }
        docker
            .remove_container(id, None)
            .await
            .map_err(|e| bollard_err("replace_ingress_runtime", e))?;
    }
    let created = docker
        .create_container(
            Some(CreateContainerOptions {
                name: Some(NAME.into()),
                ..Default::default()
            }),
            config,
        )
        .await
        .map_err(|e| bollard_err("create_ingress_runtime", e))?;
    docker
        .start_container(&created.id, None)
        .await
        .map_err(|e| bollard_err("start_ingress_runtime", e))?;
    Ok(Some(created.id))
}

pub fn spawn_reconcile_task(docker: Docker) {
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(Duration::from_secs(10));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            ticker.tick().await;
            let _lock = LOCK.lock().await;
            if let Err(error) = reconcile_locked(&docker).await {
                tracing::warn!(%error, "standalone ingress reconciliation failed");
            }
        }
    });
}
