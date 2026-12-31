// SPDX-License-Identifier: AGPL-3.0-only
//! Inventory of unused Docker resources, and removal of a chosen subset.

use std::collections::{HashMap, HashSet};

use bollard::errors::Error as DockerError;
use bollard::models::{
    BuildCache, ContainerSummary, ContainerSummaryStateEnum, ImageSummary, Network, Service, Volume,
};
use bollard::query_parameters::{
    ListContainersOptions, ListNetworksOptions, ListServicesOptions, RemoveContainerOptions,
    RemoveImageOptions,
};
use ploydok_proto::agent::{
    CleanupCandidate, CleanupSkipped, ContainerSizes, DockerCleanupResponse,
    DockerCleanupSelectedRequest, DockerCleanupSelectedResponse,
};
use tonic::Status;

use super::{audit, bollard_err, prune_docker_build_cache};

const NOT_UNUSED: &str = "in use or already removed";

// API 1.52 changed /system/df to summaries. Keep the item-level contract
// used to decide which resources can be removed, including on older engines.
#[derive(serde::Deserialize)]
#[serde(rename_all = "PascalCase")]
pub(super) struct DiskUsage {
    pub layers_size: i64,
    pub images: Option<Vec<ImageSummary>>,
    pub containers: Option<Vec<ContainerSummary>>,
    pub volumes: Option<Vec<Volume>>,
    pub build_cache: Option<Vec<BuildCache>>,
}

pub(super) fn container_sizes(df: &DiskUsage) -> Option<ContainerSizes> {
    let writable_bytes = df
        .containers
        .as_ref()?
        .iter()
        .filter_map(|container| {
            let id = container.id.as_ref().filter(|id| !id.is_empty())?;
            let size = container.size_rw.filter(|size| *size >= 0)?;
            Some((id.clone(), size))
        })
        .collect();
    Some(ContainerSizes { writable_bytes })
}

pub(super) async fn disk_usage(docker: &bollard::Docker) -> Result<DiskUsage, Status> {
    let minor = docker.client_version().minor_version.min(51);
    let client = reqwest::Client::builder()
        .unix_socket("/var/run/docker.sock")
        .timeout(std::time::Duration::from_secs(120))
        .build()
        .map_err(|e| Status::internal(format!("Docker disk usage client: {e}")))?;
    let body = client
        .get(format!("http://localhost/v1.{minor}/system/df"))
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|e| Status::internal(format!("Docker disk usage: {e}")))?
        .bytes()
        .await
        .map_err(|e| Status::internal(format!("read Docker disk usage: {e}")))?;
    serde_json::from_slice(&body)
        .map_err(|e| Status::internal(format!("decode Docker disk usage: {e}")))
}

/// Docker's `dangling` network filter only looks at running containers on this
/// host. It also lists the Swarm routing mesh, the networks of services and
/// those a stopped database needs to start again.
pub async fn unused_networks(docker: &bollard::Docker) -> Result<Vec<Network>, Status> {
    let networks = docker
        .list_networks(Some(ListNetworksOptions {
            filters: Some(HashMap::from([(
                "dangling".to_string(),
                vec!["true".to_string()],
            )])),
        }))
        .await
        .map_err(|e| bollard_err("list_networks", e))?;
    let containers = docker
        .list_containers(Some(ListContainersOptions {
            all: true,
            ..Default::default()
        }))
        .await
        .map_err(|e| bollard_err("list_containers", e))?;
    let services = match docker.list_services(None::<ListServicesOptions>).await {
        Ok(services) => services,
        // The engine is not a Swarm manager: it has no service.
        Err(DockerError::DockerResponseServerError {
            status_code: 503, ..
        }) => Vec::new(),
        Err(error) => return Err(bollard_err("list_services", error)),
    };
    Ok(removable_networks(networks, &containers, &services))
}

/// A network takes no disk space, so any doubt keeps it. Ploydok removes its
/// own networks with the project or the platform they belong to.
fn removable_networks(
    networks: Vec<Network>,
    containers: &[ContainerSummary],
    services: &[Service],
) -> Vec<Network> {
    // Containers and services refer to a network by name or by id.
    let mut used: HashSet<&str> = HashSet::new();
    for attached in containers
        .iter()
        .filter_map(|container| container.network_settings.as_ref()?.networks.as_ref())
    {
        for (name, endpoint) in attached {
            used.insert(name);
            used.extend(endpoint.network_id.as_deref());
        }
    }
    for spec in services.iter().filter_map(|service| service.spec.as_ref()) {
        let task = spec.task_template.as_ref();
        for target in task
            .and_then(|task| task.networks.as_ref())
            .into_iter()
            .chain(spec.networks.as_ref())
            .flatten()
            .filter_map(|network| network.target.as_deref())
        {
            used.insert(target);
        }
    }
    let kept = |network: &Network| {
        let owned = network.labels.as_ref().is_some_and(|labels| {
            labels.contains_key("ploydok.kind") || labels.contains_key("com.docker.stack.namespace")
        });
        let attached = [network.id.as_deref(), network.name.as_deref()]
            .into_iter()
            .flatten()
            .any(|reference| used.contains(reference));
        owned || attached || network.ingress == Some(true)
    };
    networks
        .iter()
        .filter(|network| !kept(network))
        .cloned()
        .collect()
}

pub(super) async fn remove_unused_networks(docker: &bollard::Docker) -> Result<i32, Status> {
    let mut deleted = 0;
    for id in unused_networks(docker)
        .await?
        .into_iter()
        .filter_map(|network| network.id)
    {
        // Docker refuses a network attached since the listing.
        match docker.remove_network(&id).await {
            Ok(()) => deleted += 1,
            Err(error) if already_gone(&error) => {}
            Err(error) => tracing::warn!(%id, %error, "unused network kept by the cleanup"),
        }
    }
    Ok(deleted)
}

/// A database, service or application stopped from the dashboard starts again
/// from this same container. Old Swarm tasks never do: Swarm creates new ones.
fn starts_again(labels: Option<&HashMap<String, String>>) -> bool {
    labels.is_some_and(|labels| {
        matches!(
            labels.get("ploydok.kind").map(String::as_str),
            Some("app" | "database" | "service")
        ) && !labels.contains_key("com.docker.swarm.task.id")
    })
}

fn is_removable(container: &ContainerSummary) -> bool {
    matches!(
        container.state,
        Some(
            ContainerSummaryStateEnum::CREATED
                | ContainerSummaryStateEnum::EXITED
                | ContainerSummaryStateEnum::DEAD
        )
    ) && !starts_again(container.labels.as_ref())
}

pub(super) async fn remove_stopped_containers(docker: &bollard::Docker) -> Result<i32, Status> {
    let containers = docker
        .list_containers(Some(ListContainersOptions {
            all: true,
            ..Default::default()
        }))
        .await
        .map_err(|e| bollard_err("list_containers", e))?;
    let mut deleted = 0;
    for id in containers
        .into_iter()
        .filter(is_removable)
        .filter_map(|container| container.id)
    {
        // Never forced: Docker refuses a container started since the listing.
        match docker
            .remove_container(&id, None::<RemoveContainerOptions>)
            .await
        {
            Ok(()) => deleted += 1,
            Err(error) if already_gone(&error) => {}
            Err(error) => tracing::warn!(%id, %error, "stopped container kept by the cleanup"),
        }
    }
    Ok(deleted)
}

/// Same scope as the full cleanup: stopped containers that never start again,
/// images no other container uses, unused networks and the build cache. No volumes.
pub(super) fn candidates(df: &DiskUsage, networks: &[Network]) -> Vec<CleanupCandidate> {
    let mut found = Vec::new();
    // Image id -> (containers using it, whether one of them stays).
    let mut image_users: HashMap<&str, (Vec<String>, bool)> = HashMap::new();

    for container in df.containers.iter().flatten() {
        let id = container.id.clone().unwrap_or_default();
        let removable = is_removable(container);
        if let Some(image_id) = container.image_id.as_deref() {
            let users = image_users.entry(image_id).or_default();
            users.0.push(id.clone());
            users.1 |= !removable;
        }
        if removable && !id.is_empty() {
            found.push(CleanupCandidate {
                kind: "containers".to_string(),
                name: container
                    .names
                    .as_ref()
                    .and_then(|names| names.first())
                    .map(|name| name.trim_start_matches('/').to_string())
                    .unwrap_or_else(|| id.clone()),
                id,
                size_bytes: container.size_rw.unwrap_or(0).max(0),
                blocked_by: Vec::new(),
                image: container.image.clone().unwrap_or_default(),
            });
        }
    }

    for image in df.images.iter().flatten() {
        let (blocked_by, in_use) = image_users.remove(image.id.as_str()).unwrap_or_default();
        if in_use {
            continue;
        }
        found.push(CleanupCandidate {
            kind: "images".to_string(),
            id: image.id.clone(),
            name: image_references(image)
                .into_iter()
                .next()
                .unwrap_or_else(|| image.id.clone()),
            size_bytes: if image.shared_size >= 0 {
                image.size.saturating_sub(image.shared_size).max(0)
            } else {
                0
            },
            blocked_by,
            image: String::new(),
        });
    }

    for network in networks {
        if let Some(id) = network.id.clone() {
            found.push(CleanupCandidate {
                kind: "networks".to_string(),
                name: network.name.clone().unwrap_or_else(|| id.clone()),
                id,
                ..Default::default()
            });
        }
    }

    let mut unused_cache = df
        .build_cache
        .iter()
        .flatten()
        .filter(|cache| cache.in_use == Some(false))
        .peekable();
    if unused_cache.peek().is_some() {
        found.push(CleanupCandidate {
            kind: "build_cache".to_string(),
            id: "docker".to_string(),
            name: "docker".to_string(),
            size_bytes: unused_cache
                .filter(|cache| cache.shared == Some(false))
                .filter_map(|cache| cache.size)
                .map(|size| size.max(0))
                .sum(),
            ..Default::default()
        });
    }

    found.sort_by(|a, b| {
        b.size_bytes
            .cmp(&a.size_bytes)
            .then_with(|| a.name.cmp(&b.name))
    });
    found
}

fn image_references(image: &ImageSummary) -> Vec<String> {
    image
        .repo_tags
        .iter()
        .chain(&image.repo_digests)
        .filter(|reference| !reference.contains("<none>"))
        .cloned()
        .collect()
}

fn already_gone(error: &DockerError) -> bool {
    matches!(
        error,
        DockerError::DockerResponseServerError {
            status_code: 404,
            ..
        }
    )
}

/// Docker refuses to remove by id an image with several references, so each
/// reference goes first. Never forced: Docker keeps an image in use.
async fn remove_image(docker: &bollard::Docker, image: &ImageSummary) -> Result<(), DockerError> {
    let mut targets = image_references(image);
    targets.push(image.id.clone());
    for target in targets {
        let options = RemoveImageOptions {
            force: false,
            noprune: false,
            ..Default::default()
        };
        match docker.remove_image(&target, Some(options), None).await {
            Err(error) if !already_gone(&error) => return Err(error),
            _ => {}
        }
    }
    Ok(())
}

/// One resource failing never stops the others: it is reported as skipped.
pub async fn clean_selected(
    docker: &bollard::Docker,
    request: DockerCleanupSelectedRequest,
) -> Result<DockerCleanupSelectedResponse, Status> {
    let df = disk_usage(docker).await?;
    let networks = unused_networks(docker).await?;
    let allowed: HashMap<(String, String), i64> = candidates(&df, &networks)
        .into_iter()
        .map(|item| ((item.kind, item.id), item.size_bytes))
        .collect();
    let allowed_size =
        |kind: &str, id: &str| allowed.get(&(kind.to_string(), id.to_string())).copied();

    let mut cleaned = DockerCleanupResponse::default();
    let mut skipped = Vec::new();
    let mut skip = |kind: &str, id: String, reason: String| {
        skipped.push(CleanupSkipped {
            kind: kind.to_string(),
            id,
            reason,
        })
    };

    for id in request.container_ids {
        if allowed_size("containers", &id).is_none() {
            skip("containers", id, NOT_UNUSED.to_string());
            continue;
        }
        let options = RemoveContainerOptions {
            v: false,
            force: false,
            link: false,
        };
        match docker.remove_container(&id, Some(options)).await {
            Ok(()) => cleaned.stopped_containers_deleted += 1,
            Err(error) => skip("containers", id, error.to_string()),
        }
    }

    if !request.image_ids.is_empty() {
        // Untagging succeeds on an image a container still uses, so usage is
        // read again once the selected containers are gone.
        let used: HashSet<String> = docker
            .list_containers(Some(ListContainersOptions {
                all: true,
                ..Default::default()
            }))
            .await
            .map_err(|e| bollard_err("list_containers", e))?
            .into_iter()
            .filter_map(|container| container.image_id)
            .collect();
        for id in request.image_ids {
            let image = df.images.iter().flatten().find(|image| image.id == id);
            let (Some(size), Some(image), false) =
                (allowed_size("images", &id), image, used.contains(&id))
            else {
                skip("images", id, NOT_UNUSED.to_string());
                continue;
            };
            match remove_image(docker, image).await {
                Ok(()) => {
                    cleaned.unused_images_deleted += 1;
                    cleaned.images_space_reclaimed_bytes += size;
                }
                Err(error) => skip("images", id, error.to_string()),
            }
        }
    }

    for id in request.network_ids {
        if allowed_size("networks", &id).is_none() {
            skip("networks", id, NOT_UNUSED.to_string());
            continue;
        }
        match docker.remove_network(&id).await {
            Ok(()) => cleaned.unused_networks_deleted += 1,
            Err(error) => skip("networks", id, error.to_string()),
        }
    }

    if request.build_cache {
        match prune_docker_build_cache().await {
            Ok(bytes) => cleaned.builder_cache_space_reclaimed_bytes = bytes,
            Err(status) => skip(
                "build_cache",
                "docker".to_string(),
                status.message().to_string(),
            ),
        }
    }

    audit(
        "docker_cleanup_selected",
        &format!(
            "containers={},images={},networks={},skipped={}:no-volumes",
            cleaned.stopped_containers_deleted,
            cleaned.unused_images_deleted,
            cleaned.unused_networks_deleted,
            skipped.len()
        ),
        Ok(()),
    );
    Ok(DockerCleanupSelectedResponse {
        cleaned: Some(cleaned),
        skipped,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn summary_only_disk_usage_is_not_an_empty_cleanup_inventory() {
        assert!(serde_json::from_value::<DiskUsage>(json!({
            "ImageUsage": { "TotalCount": 2 },
            "ContainerUsage": { "TotalCount": 1 }
        }))
        .is_err());
    }

    #[test]
    fn container_sizes_keep_zero_and_full_ids_but_skip_unknown_measurements() {
        let first = "a".repeat(64);
        let second = format!("{}b", "a".repeat(63));
        let df: DiskUsage = serde_json::from_value(json!({
            "LayersSize": 0,
            "Containers": [
                { "Id": first, "SizeRw": 0, "State": "running" },
                { "Id": second, "SizeRw": 12, "State": "exited" },
                { "Id": "missing" },
                { "Id": "negative", "SizeRw": -1 },
                { "Id": "", "SizeRw": 4 },
                { "SizeRw": 9 }
            ]
        }))
        .unwrap();
        let sizes = container_sizes(&df).unwrap();
        assert_eq!(
            sizes.writable_bytes,
            HashMap::from([(first, 0), (second, 12)])
        );
        assert!(container_sizes(&DiskUsage {
            containers: None,
            ..df
        })
        .is_none());
    }

    #[test]
    fn keeps_networks_docker_wrongly_calls_dangling() {
        let network = |name: &str, extra: serde_json::Value| -> Network {
            let mut value = json!({ "Name": name, "Id": format!("id-{name}") });
            value
                .as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            serde_json::from_value(value).unwrap()
        };
        let networks = vec![
            network("ingress", json!({ "Ingress": true })),
            network("service-by-id", json!({})),
            network("service-by-name", json!({})),
            network("stopped-database", json!({})),
            network(
                "project",
                json!({ "Labels": { "ploydok.kind": "project-network" } }),
            ),
            network(
                "platform",
                json!({ "Labels": { "com.docker.stack.namespace": "ploydok" } }),
            ),
            network("free", json!({ "Labels": {} })),
        ];
        let containers: Vec<ContainerSummary> = serde_json::from_value(json!([
            { "Id": "db", "State": "exited",
              "NetworkSettings": { "Networks": { "stopped-database": { "NetworkID": "" } } } },
            { "Id": "bare", "State": "running" }
        ]))
        .unwrap();
        let services: Vec<Service> = serde_json::from_value(json!([
            { "Spec": { "TaskTemplate": { "Networks": [{ "Target": "id-service-by-id" }] } } },
            { "Spec": { "Networks": [{ "Target": "service-by-name" }] } }
        ]))
        .unwrap();
        let found: Vec<_> = removable_networks(networks, &containers, &services)
            .into_iter()
            .filter_map(|network| network.name)
            .collect();
        assert_eq!(found, ["free"]);
    }

    #[test]
    fn lists_only_unused_resources_and_what_holds_them() {
        let image = |id: &str, tags: &[&str], size: i64, shared: i64| {
            json!({
                "Id": id, "ParentId": "", "RepoTags": tags, "RepoDigests": [],
                "Created": 0, "Size": size, "SharedSize": shared, "Labels": {}, "Containers": 0
            })
        };
        let df: DiskUsage = serde_json::from_value(json!({
            "LayersSize": 1700,
            "Images": [
                image("sha256:live", &["live:1"], 900, 0),
                image("sha256:held", &["held:1"], 500, 100),
                image("sha256:free", &["<none>:<none>"], 300, 0),
                image("sha256:db", &["postgres:16"], 800, 0),
            ],
            "Containers": [
                { "Id": "run", "Names": ["/run"], "ImageID": "sha256:live", "State": "running" },
                { "Id": "old", "Names": ["/old"], "ImageID": "sha256:live", "State": "exited" },
                { "Id": "idle", "Names": ["/idle"], "ImageID": "sha256:held", "State": "created", "SizeRw": 7 },
                { "Id": "wait", "Names": ["/wait"], "State": "paused" },
                { "Id": "db", "Names": ["/db"], "ImageID": "sha256:db", "State": "exited",
                  "Labels": { "ploydok.kind": "database" } },
                { "Id": "task", "Names": ["/task"], "ImageID": "sha256:live", "State": "exited",
                  "Labels": { "ploydok.kind": "app", "com.docker.swarm.task.id": "t1" } },
            ],
            "Volumes": [{
                "Name": "data", "Driver": "local", "Mountpoint": "/x", "Labels": {},
                "Scope": "local", "Options": {}, "UsageData": { "Size": 9000, "RefCount": 0 }
            }],
            "BuildCache": [
                { "ID": "a", "InUse": false, "Shared": false, "Size": 40 },
                { "ID": "b", "InUse": true, "Shared": false, "Size": 80 },
            ],
        }))
        .unwrap();
        let networks = vec![Network {
            id: Some("net".to_string()),
            name: Some("old_default".to_string()),
            ..Default::default()
        }];

        let found = candidates(&df, &networks);
        let summary: Vec<(&str, &str, i64)> = found
            .iter()
            .map(|item| (item.kind.as_str(), item.name.as_str(), item.size_bytes))
            .collect();
        assert_eq!(
            summary,
            [
                ("images", "held:1", 400),
                ("images", "sha256:free", 300),
                ("build_cache", "docker", 40),
                ("containers", "idle", 7),
                ("containers", "old", 0),
                ("networks", "old_default", 0),
                ("containers", "task", 0),
            ]
        );
        assert_eq!(found[0].blocked_by, ["idle"]);
        assert!(found[1].blocked_by.is_empty());
    }
}
