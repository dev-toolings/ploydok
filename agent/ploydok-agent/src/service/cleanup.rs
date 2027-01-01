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

use super::storage::{repository, PLATFORM_IMAGES, PROJECT};
use super::{audit, bollard_err, prune_docker_build_cache};
use crate::validator::MANAGED_IMAGE_REGISTRIES;

const NOT_UNUSED: &str = "in use or already removed";
const OFFICIAL_REGISTRY: &str = "ghcr.io/dev-toolings";

/// What the cleanup may touch. Other projects run on a shared host: only what
/// carries a mark of Ploydok is removed there.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum CleanupScope {
    Host,
    Ploydok,
}

impl CleanupScope {
    pub(super) fn from_env() -> Self {
        let mode = std::env::var("PLOYDOK_INSTALL_MODE").unwrap_or_default();
        if mode.is_empty() {
            tracing::warn!(
                "PLOYDOK_INSTALL_MODE is not set: the Docker cleanup covers the whole host"
            );
        }
        let scope = Self::from_mode(&mode);
        tracing::info!(%mode, ?scope, "Docker cleanup scope");
        scope
    }

    /// A descriptor older than this setting keeps the behaviour it had.
    fn from_mode(mode: &str) -> Self {
        match mode {
            "" | "takeover" | "bootstrap-http" => Self::Host,
            _ => Self::Ploydok,
        }
    }

    fn includes_container(self, container: &ContainerSummary) -> bool {
        self == Self::Host
            || container.labels.as_ref().is_some_and(|labels| {
                labels.keys().any(|key| key.starts_with("ploydok."))
                    || labels
                        .get("com.docker.stack.namespace")
                        .is_some_and(|stack| stack == PROJECT)
            })
    }

    /// Removing an image removes all its references, so one foreign reference
    /// keeps it. An image without any reference has no known owner.
    pub(super) fn includes_image(self, image: &ImageSummary) -> bool {
        let references = image_references(image);
        self == Self::Host
            || (!references.is_empty() && references.iter().all(|found| is_ploydok_image(found)))
    }

    /// Networks and the build cache of the Docker engine name no owner.
    pub(super) fn includes_unmarked(self) -> bool {
        self == Self::Host
    }
}

fn is_ploydok_image(reference: &str) -> bool {
    let Some((registry, _)) = reference.rsplit_once('/') else {
        return false;
    };
    let name = repository(reference);
    // Releases before the Adminer service shipped their own Adminer image.
    let platform = PLATFORM_IMAGES.contains(&name) || name == "ploydok-adminer";
    let app = name.starts_with("app-") || name.starts_with("preview-app-");
    (registry == OFFICIAL_REGISTRY && platform)
        || (MANAGED_IMAGE_REGISTRIES.contains(&registry) && (platform || app))
}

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
    /// Ids of the images Swarm services run, not part of Docker's answer.
    #[serde(skip)]
    pub service_images: HashSet<String>,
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
    let mut df: DiskUsage = serde_json::from_slice(&body)
        .map_err(|e| Status::internal(format!("decode Docker disk usage: {e}")))?;
    df.service_images = service_images(docker).await?;
    Ok(df)
}

async fn swarm_services(docker: &bollard::Docker) -> Result<Vec<Service>, Status> {
    match docker.list_services(None::<ListServicesOptions>).await {
        Ok(services) => Ok(services),
        // The engine is not a Swarm manager: it has no service.
        Err(DockerError::DockerResponseServerError {
            status_code: 503, ..
        }) => Ok(Vec::new()),
        Err(error) => Err(bollard_err("list_services", error)),
    }
}

/// A service scaled to 0 has no container to hold the image it starts from.
async fn service_images(docker: &bollard::Docker) -> Result<HashSet<String>, Status> {
    let references: HashSet<String> = swarm_services(docker)
        .await?
        .into_iter()
        .filter_map(|service| service.spec?.task_template?.container_spec?.image)
        .collect();
    let mut ids = HashSet::new();
    for reference in references {
        // Once its tag moved, Docker no longer finds `name:tag@digest` although
        // the image is still there. Its containerd store uses the digest as id.
        ids.extend(reference.split_once('@').map(|(_, digest)| digest.into()));
        match docker.inspect_image(&reference).await {
            Ok(image) => ids.extend(image.id),
            Err(error) if already_gone(&error) => {}
            Err(error) => return Err(bollard_err("inspect service image", error)),
        }
    }
    Ok(ids)
}

async fn images_in_use(docker: &bollard::Docker) -> Result<HashSet<String>, Status> {
    let mut used = service_images(docker).await?;
    used.extend(
        docker
            .list_containers(Some(ListContainersOptions {
                all: true,
                ..Default::default()
            }))
            .await
            .map_err(|e| bollard_err("list_containers", e))?
            .into_iter()
            .filter_map(|container| container.image_id),
    );
    Ok(used)
}

/// Docker's `dangling` network filter only looks at running containers on this
/// host. It also lists the Swarm routing mesh, the networks of services and
/// those a stopped database needs to start again.
pub async fn unused_networks(
    docker: &bollard::Docker,
    scope: CleanupScope,
) -> Result<Vec<Network>, Status> {
    if !scope.includes_unmarked() {
        return Ok(Vec::new());
    }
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
    let services = swarm_services(docker).await?;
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

pub(super) async fn remove_unused_networks(
    docker: &bollard::Docker,
    scope: CleanupScope,
) -> Result<i32, Status> {
    let mut deleted = 0;
    for id in unused_networks(docker, scope)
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

fn is_removable(container: &ContainerSummary, scope: CleanupScope) -> bool {
    matches!(
        container.state,
        Some(
            ContainerSummaryStateEnum::CREATED
                | ContainerSummaryStateEnum::EXITED
                | ContainerSummaryStateEnum::DEAD
        )
    ) && !starts_again(container.labels.as_ref())
        && scope.includes_container(container)
}

pub(super) async fn remove_stopped_containers(
    docker: &bollard::Docker,
    scope: CleanupScope,
) -> Result<i32, Status> {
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
        .filter(|container| is_removable(container, scope))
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
/// images no other container or service uses, unused networks and the build cache. No volumes.
/// The networks are already limited to the scope.
pub(super) fn candidates(
    df: &DiskUsage,
    networks: &[Network],
    scope: CleanupScope,
) -> Vec<CleanupCandidate> {
    let mut found = Vec::new();
    // Image id -> (containers using it, whether one of them stays).
    let mut image_users: HashMap<&str, (Vec<String>, bool)> = HashMap::new();

    for container in df.containers.iter().flatten() {
        let id = container.id.clone().unwrap_or_default();
        let removable = is_removable(container, scope);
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
        if in_use || df.service_images.contains(&image.id) || !scope.includes_image(image) {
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
        .filter(|cache| scope.includes_unmarked() && cache.in_use == Some(false))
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

#[derive(Default)]
struct RemovedImages {
    count: i32,
    bytes: i64,
    /// Image id and reason.
    skipped: Vec<(String, String)>,
}

/// Untagging succeeds on an image a container still uses, so usage is read
/// again here, once the containers to clean are gone.
async fn remove_images(
    docker: &bollard::Docker,
    df: &DiskUsage,
    ids: Vec<String>,
    scope: CleanupScope,
) -> Result<RemovedImages, Status> {
    let mut removed = RemovedImages::default();
    if ids.is_empty() {
        return Ok(removed);
    }
    let sizes: HashMap<String, i64> = candidates(df, &[], scope)
        .into_iter()
        .filter(|item| item.kind == "images")
        .map(|item| (item.id, item.size_bytes))
        .collect();
    let used = images_in_use(docker).await?;
    for id in ids {
        let image = df.images.iter().flatten().find(|image| image.id == id);
        let (Some(size), Some(image), false) = (sizes.get(&id), image, used.contains(&id)) else {
            removed.skipped.push((id, NOT_UNUSED.to_string()));
            continue;
        };
        match remove_image(docker, image).await {
            Ok(()) => {
                removed.count += 1;
                removed.bytes += size;
            }
            Err(error) => removed.skipped.push((id, error.to_string())),
        }
    }
    Ok(removed)
}

/// Docker's own prune also keeps a tag that a container names with the digest
/// of another image, and ignores services. Returns the count and the bytes.
pub(super) async fn remove_unused_images(
    docker: &bollard::Docker,
    scope: CleanupScope,
) -> Result<(i32, i64), Status> {
    let df = disk_usage(docker).await?;
    let ids = candidates(&df, &[], scope)
        .into_iter()
        .filter(|item| item.kind == "images")
        .map(|item| item.id)
        .collect();
    let removed = remove_images(docker, &df, ids, scope).await?;
    for (id, reason) in &removed.skipped {
        tracing::warn!(%id, %reason, "unused image kept by the cleanup");
    }
    Ok((removed.count, removed.bytes))
}

/// One resource failing never stops the others: it is reported as skipped.
pub async fn clean_selected(
    docker: &bollard::Docker,
    request: DockerCleanupSelectedRequest,
    scope: CleanupScope,
) -> Result<DockerCleanupSelectedResponse, Status> {
    let df = disk_usage(docker).await?;
    let networks = unused_networks(docker, scope).await?;
    let allowed: HashMap<(String, String), i64> = candidates(&df, &networks, scope)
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

    let images = remove_images(docker, &df, request.image_ids, scope).await?;
    cleaned.unused_images_deleted = images.count;
    cleaned.images_space_reclaimed_bytes = images.bytes;
    for (id, reason) in images.skipped {
        skip("images", id, reason);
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

    if request.build_cache && !scope.includes_unmarked() {
        skip("build_cache", "docker".to_string(), NOT_UNUSED.to_string());
    } else if request.build_cache {
        match prune_docker_build_cache(scope).await {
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
        let mut df: DiskUsage = serde_json::from_value(json!({
            "LayersSize": 1700,
            "Images": [
                image("sha256:live", &["live:1"], 900, 0),
                image("sha256:held", &["held:1"], 500, 100),
                image("sha256:free", &["<none>:<none>"], 300, 0),
                image("sha256:db", &["postgres:16"], 800, 0),
                image("sha256:scaled", &["caddy:2"], 700, 0),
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
        // A service scaled to 0: no container uses its image.
        df.service_images = HashSet::from(["sha256:scaled".to_string()]);
        let networks = vec![Network {
            id: Some("net".to_string()),
            name: Some("old_default".to_string()),
            ..Default::default()
        }];

        let found = candidates(&df, &networks, CleanupScope::Host);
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

    #[test]
    fn only_a_dedicated_server_gives_the_whole_host_to_the_cleanup() {
        for (mode, scope) in [
            ("takeover", CleanupScope::Host),
            ("bootstrap-http", CleanupScope::Host),
            ("", CleanupScope::Host),
            ("coexist", CleanupScope::Ploydok),
            ("development", CleanupScope::Ploydok),
        ] {
            assert_eq!(CleanupScope::from_mode(mode), scope, "{mode}");
        }
    }

    #[test]
    fn a_shared_host_only_offers_what_belongs_to_ploydok() {
        let image = |id: &str, tags: &[&str], digests: &[&str]| {
            json!({
                "Id": id, "ParentId": "", "RepoTags": tags, "RepoDigests": digests,
                "Created": 0, "Size": 10, "SharedSize": 0, "Labels": {}, "Containers": 0
            })
        };
        let stopped = |id: &str, image: &str, labels: serde_json::Value| {
            json!({ "Id": id, "Names": [format!("/{id}")], "ImageID": image,
                    "State": "exited", "Labels": labels })
        };
        let mut df: DiskUsage = serde_json::from_value(json!({
            "LayersSize": 0,
            "Images": [
                image("own-app", &["127.0.0.1:5000/app-abc:c1"], &[]),
                image("own-preview", &["127.0.0.1:5000/preview-app-abc:c1"], &[]),
                // Pulled by digest, or its tag moved to a newer image.
                image("own-platform", &[], &["127.0.0.1:5000/ploydok-api@sha256:1"]),
                image("own-official", &["ghcr.io/dev-toolings/ploydok-web:1"], &[]),
                image("own-held-by-own", &["127.0.0.1:5000/app-held:c1"], &[]),
                image("own-held-by-foreign", &["127.0.0.1:5000/app-used:c1"], &[]),
                image("own-scaled", &["127.0.0.1:5000/app-scaled:c1"], &[]),
                image("own-and-foreign-tag", &["127.0.0.1:5000/app-abc:c2", "shop:1"], &[]),
                image("foreign-public", &["postgres:16"], &[]),
                image("foreign-local", &["shop-api:latest"], &[]),
                image("foreign-registry", &["127.0.0.1:5000/shop:1"], &[]),
                image("foreign-name", &["docker.io/someone/app-abc:1"], &[]),
                image("foreign-untagged", &["<none>:<none>"], &["<none>@<none>"]),
            ],
            "Containers": [
                stopped("own-task", "own-held-by-own",
                    json!({ "ploydok.kind": "app", "com.docker.swarm.task.id": "t1" })),
                stopped("own-stack", "postgres", json!({ "com.docker.stack.namespace": "ploydok" })),
                stopped("own-database", "postgres", json!({ "ploydok.kind": "database" })),
                stopped("foreign", "own-held-by-foreign", json!({ "com.docker.compose.project": "shop" })),
                stopped("foreign-stack", "shop", json!({ "com.docker.stack.namespace": "shop" })),
                { "Id": "foreign-bare", "State": "created" },
            ],
            "BuildCache": [{ "ID": "a", "InUse": false, "Shared": false, "Size": 40 }],
        }))
        .unwrap();
        df.service_images = HashSet::from(["own-scaled".to_string()]);
        let offered = |scope| -> HashSet<String> {
            candidates(&df, &[], scope)
                .into_iter()
                .map(|item| item.id)
                .collect()
        };
        let ids =
            |ids: &[&str]| -> HashSet<String> { ids.iter().map(|id| id.to_string()).collect() };

        let own = ids(&[
            "own-app",
            "own-preview",
            "own-platform",
            "own-official",
            "own-held-by-own",
            "own-task",
            "own-stack",
        ]);
        assert_eq!(offered(CleanupScope::Ploydok), own);

        let foreign = ids(&[
            "own-held-by-foreign",
            "own-and-foreign-tag",
            "foreign-public",
            "foreign-local",
            "foreign-registry",
            "foreign-name",
            "foreign-untagged",
            "foreign",
            "foreign-stack",
            "foreign-bare",
            "docker",
        ]);
        assert_eq!(offered(CleanupScope::Host), &own | &foreign);
    }

    /// The address answers nothing: any request to Docker would fail.
    #[tokio::test]
    async fn a_shared_host_keeps_its_networks_and_docker_build_cache() {
        let docker = bollard::Docker::connect_with_http(
            "http://127.0.0.1:1",
            1,
            bollard::API_DEFAULT_VERSION,
        )
        .unwrap();
        let shared = CleanupScope::Ploydok;
        assert!(unused_networks(&docker, shared).await.unwrap().is_empty());
        assert_eq!(remove_unused_networks(&docker, shared).await.unwrap(), 0);
        assert_eq!(prune_docker_build_cache(shared).await.unwrap(), 0);
        assert!(unused_networks(&docker, CleanupScope::Host).await.is_err());
    }

    /// Needs Docker as a Swarm manager and `redis:7-alpine`. Creates and removes
    /// only its own images, containers and services.
    #[tokio::test]
    #[ignore]
    async fn an_image_whose_tag_moved_is_removed_and_the_used_ones_stay() {
        let docker = bollard::Docker::connect_with_local_defaults().unwrap();
        let name = format!("ploydok-cleanup-test-{}", std::process::id());
        let tag = format!("{name}:1");
        let scaled = format!("{name}-scaled:1");
        let moved = format!("{name}-moved:1");
        let run = |args: &[&str]| {
            let output = std::process::Command::new("docker")
                .args(args)
                .output()
                .unwrap();
            let error = String::from_utf8_lossy(&output.stderr).to_string();
            let text = String::from_utf8(output.stdout).unwrap();
            (output.status.success(), text.trim().to_string(), error)
        };
        // A commit gives a distinct image without pulling anything.
        let build = |tag: &str, label: &str| {
            let source = format!("{name}-source");
            run(&["create", "--name", &source, "redis:7-alpine"]);
            let change = format!("LABEL ploydok.test={label}");
            let built = run(&["commit", "--change", &change, &source, tag]);
            run(&["rm", &source]);
            assert!(built.0, "{}", built.2);
            built.1
        };

        let old = build(&tag, "old");
        // A stopped database: its container names the tag together with the
        // digest of the old image.
        let created = run(&[
            "create",
            "--label",
            "ploydok.kind=database",
            "--name",
            &name,
            &format!("{tag}@{old}"),
        ]);
        let new = build(&tag, "new");
        let by_tag = build(&scaled, "by-tag");
        let pinned = build(&moved, "pinned");
        let service = |suffix: &str, image: &str| {
            let name = format!("{name}-{suffix}");
            let options = ["--detach", "--no-resolve-image", "--replicas", "0"];
            let args = [
                &["service", "create"],
                &options[..],
                &["--name", &name, image],
            ]
            .concat();
            run(&args)
        };
        let services = [
            service("tag", &scaled),
            service("digest", &format!("{moved}@{pinned}")),
        ];
        let unpinned = build(&moved, "unpinned");

        let ids = [&old, &new, &by_tag, &pinned, &unpinned].map(String::clone);
        let result = async {
            let df = disk_usage(&docker).await?;
            let listed: HashSet<String> = candidates(&df, &[], CleanupScope::Host)
                .into_iter()
                .map(|item| item.id)
                .filter(|id| ids.contains(id))
                .collect();
            let removed = remove_images(&docker, &df, ids.to_vec(), CleanupScope::Host).await?;
            Ok::<_, Status>((listed, removed))
        }
        .await;
        let left = ids.clone().map(|id| run(&["image", "inspect", &id]).0);

        run(&[
            "service",
            "rm",
            &format!("{name}-tag"),
            &format!("{name}-digest"),
        ]);
        run(&["rm", "-f", &name]);
        for id in &ids {
            run(&["image", "rm", "-f", id]);
        }
        for (ok, _, error) in services.iter().chain([&created]) {
            assert!(ok, "{error}");
        }
        let (listed, removed) = result.unwrap();
        assert_eq!(listed, HashSet::from([new, unpinned]));
        assert_eq!(left, [true, false, true, true, false]);
        assert_eq!(removed.count, 2);
        let skipped: Vec<_> = removed.skipped.into_iter().map(|(id, _)| id).collect();
        assert_eq!(skipped, [old, by_tag, pinned]);
    }
}
