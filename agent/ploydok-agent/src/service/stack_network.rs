// SPDX-License-Identifier: AGPL-3.0-only

//! Private networks where the services of one Compose stack find each other.

use std::{collections::HashMap, time::Duration};

use bollard::{
    models::{EndpointSettings, NetworkAttachmentConfig, NetworkConnectRequest},
    query_parameters::{ListContainersOptions, ListNetworksOptions},
    Docker,
};
use ploydok_proto::agent::ComposeRuntime;
use tokio::sync::{Mutex, MutexGuard};
use tonic::Status;

use super::bollard_err;

const KIND: &str = "ploydok.kind=compose-stack";

/// Held from the lookup of a network until a workload uses it, so that a
/// cleanup cannot remove it in between.
static LOCK: Mutex<()> = Mutex::const_new(());

fn wanted(runtime: Option<&ComposeRuntime>) -> Option<&ComposeRuntime> {
    runtime.filter(|runtime| !runtime.stack_network.is_empty())
}

pub(super) async fn ensure(
    docker: &Docker,
    runtime: Option<&ComposeRuntime>,
    driver: &str,
) -> Result<Option<MutexGuard<'static, ()>>, Status> {
    let Some(runtime) = wanted(runtime) else {
        return Ok(None);
    };
    let guard = LOCK.lock().await;
    match docker.inspect_network(&runtime.stack_network, None).await {
        Ok(_) => {}
        Err(bollard::errors::Error::DockerResponseServerError {
            status_code: 404, ..
        }) => {
            docker
                .create_network(bollard::models::NetworkCreateRequest {
                    name: runtime.stack_network.clone(),
                    driver: Some(driver.into()),
                    labels: Some(HashMap::from([(
                        "ploydok.kind".into(),
                        "compose-stack".into(),
                    )])),
                    ..Default::default()
                })
                .await
                .map_err(|e| bollard_err("create stack network", e))?;
        }
        Err(e) => return Err(bollard_err("inspect stack network", e)),
    }
    Ok(Some(guard))
}

pub(super) fn attachment(runtime: Option<&ComposeRuntime>) -> Option<NetworkAttachmentConfig> {
    wanted(runtime).map(|runtime| NetworkAttachmentConfig {
        target: Some(runtime.stack_network.clone()),
        aliases: Some(vec![runtime.stack_alias.clone()]),
        ..Default::default()
    })
}

pub(super) async fn connect(
    docker: &Docker,
    runtime: Option<&ComposeRuntime>,
    container: &str,
) -> Result<(), Status> {
    let Some(runtime) = wanted(runtime) else {
        return Ok(());
    };
    docker
        .connect_network(
            &runtime.stack_network,
            NetworkConnectRequest {
                container: container.to_string(),
                endpoint_config: Some(EndpointSettings {
                    aliases: Some(vec![runtime.stack_alias.clone()]),
                    ..Default::default()
                }),
            },
        )
        .await
        .map_err(|e| bollard_err("connect stack network", e))
}

/// Remove the stack networks nothing uses, and return how many are left.
async fn sweep(docker: &Docker) -> Result<usize, bollard::errors::Error> {
    let _guard = LOCK.lock().await;
    let networks = docker
        .list_networks(Some(ListNetworksOptions {
            filters: Some(HashMap::from([("label".into(), vec![KIND.into()])])),
        }))
        .await?;
    let mut left = 0;
    for network in networks.into_iter().filter_map(|network| network.id) {
        // Docker would let go of a network that only stopped containers need.
        let containers = docker
            .list_containers(Some(ListContainersOptions {
                all: true,
                filters: Some(HashMap::from([(
                    "network".to_string(),
                    vec![network.clone()],
                )])),
                ..Default::default()
            }))
            .await?;
        // It refuses by itself while a service or one of its tasks remains.
        if !containers.is_empty() || docker.remove_network(&network).await.is_err() {
            left += 1;
        }
    }
    Ok(left)
}

/// Tasks leave their network some time after their service is removed. Each
/// removal looks at every stack network, so one missed here goes next time.
pub(super) fn release(docker: &Docker) {
    let docker = docker.clone();
    tokio::spawn(async move {
        for _ in 0..12 {
            match sweep(&docker).await {
                Ok(0) => return,
                Ok(_) => {}
                Err(e) => tracing::warn!(error = %e, "stack network cleanup failed"),
            }
            tokio::time::sleep(Duration::from_secs(5)).await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    fn docker_cli(args: &[&str]) -> String {
        let output = Command::new("docker").args(args).output().unwrap();
        String::from_utf8(output.stdout).unwrap().trim().to_string()
    }

    /// Needs Docker and `redis:7-alpine`.
    #[tokio::test]
    #[ignore]
    async fn services_answer_to_their_compose_name_until_the_last_one_is_gone() {
        let docker = Docker::connect_with_local_defaults().unwrap();
        let name = format!("ploydok-stack-test-{}", std::process::id());
        let runtime = |alias: &str| ComposeRuntime {
            stack_network: name.clone(),
            stack_alias: alias.into(),
            ..Default::default()
        };
        let mut ids = Vec::new();
        for alias in ["my_db", "web"] {
            let runtime = runtime(alias);
            let guard = ensure(&docker, Some(&runtime), "bridge").await.unwrap();
            let id = docker_cli(&["create", "redis:7-alpine"]);
            connect(&docker, Some(&runtime), &id).await.unwrap();
            drop(guard);
            docker_cli(&["start", &id]);
            ids.push(id);
        }
        let answer = docker_cli(&["exec", &ids[1], "redis-cli", "-h", "my_db", "ping"]);
        docker_cli(&["stop", "-t", "1", &ids[0], &ids[1]]);
        sweep(&docker).await.unwrap();
        let kept = docker.inspect_network(&name, None).await.is_ok();
        docker_cli(&["rm", "-f", "-v", &ids[0], &ids[1]]);
        sweep(&docker).await.unwrap();
        let gone = docker.inspect_network(&name, None).await.is_err();
        assert_eq!((answer.as_str(), kept, gone), ("PONG", true, true));
    }
}
