// SPDX-License-Identifier: AGPL-3.0-only
//! Who uses the disk and the memory of the host: the applications, Ploydok or
//! the build cache. Each byte is counted once. Nothing is split by a guess.

use std::collections::{BTreeMap, HashMap};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering::Relaxed};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use bollard::models::{ContainerMemoryStats, ContainerSummary, ImageSummary};
use bollard::query_parameters::{ListContainersOptions, StatsOptions};
use futures::StreamExt;
use ploydok_proto::agent::{ContainerMemory, RegistryUsage, StorageItem};
use tonic::Status;

use super::bollard_err;
use super::cleanup::DiskUsage;

const PROJECT: &str = "ploydok";
/// Data of the managed databases and services, one folder each.
const DATA_ROOT: &str = "/var/lib/ploydok/volumes";
const APP_VOLUMES_ROOT: &str = "/var/lib/ploydok/app-volumes";
const PLATFORM_IMAGES: [&str; 5] = [
    "ploydok-api",
    "ploydok-web",
    "ploydok-agent",
    "ploydok-caddy",
    "ploydok-adminer",
];

#[derive(Clone, Copy, PartialEq, Eq, Debug, PartialOrd, Ord)]
enum Owner {
    Apps,
    Platform,
}

impl Owner {
    fn as_str(self) -> &'static str {
        match self {
            Self::Apps => "apps",
            Self::Platform => "platform",
        }
    }
}

fn container_owner(container: &ContainerSummary) -> Option<Owner> {
    let labels = container.labels.as_ref()?;
    let is = |key: &str, value: &str| labels.get(key).is_some_and(|found| found == value);
    if is("com.docker.stack.namespace", PROJECT)
        || is("com.docker.compose.project", PROJECT)
        || is("ploydok.kind", "infra")
        || is("ploydok.kind", "ingress")
        || labels.contains_key("ploydok.service")
    {
        return Some(Owner::Platform);
    }
    labels.contains_key("ploydok.kind").then_some(Owner::Apps)
}

/// Repository name without registry, tag or digest.
fn repository(reference: &str) -> &str {
    let name = reference.rsplit('/').next().unwrap_or(reference);
    name.split(['@', ':']).next().unwrap_or(name)
}

fn image_owner(image: &ImageSummary, users: &HashMap<&str, Owner>) -> Option<Owner> {
    let repositories = || {
        image
            .repo_tags
            .iter()
            .chain(image.repo_digests.iter())
            .map(|reference| repository(reference))
    };
    if repositories().any(|name| PLATFORM_IMAGES.contains(&name)) {
        return Some(Owner::Platform);
    }
    if repositories().any(|name| name.starts_with("app-") || name.starts_with("preview-")) {
        return Some(Owner::Apps);
    }
    users.get(image.id.as_str()).copied()
}

fn exclusive_size(image: &ImageSummary) -> i64 {
    if image.shared_size < 0 {
        return 0;
    }
    image.size.saturating_sub(image.shared_size).max(0)
}

fn item(owner: &str, kind: &str, name: &str, bytes: i64) -> StorageItem {
    StorageItem {
        owner: owner.to_string(),
        kind: kind.to_string(),
        name: name.to_string(),
        bytes,
    }
}

pub(super) struct Folders {
    /// Folder name and allocated bytes.
    pub data: Vec<(String, i64)>,
    pub app_volumes: i64,
}

pub(super) fn items(
    df: &DiskUsage,
    folders: &Folders,
    registry: Option<&RegistryUsage>,
) -> Vec<StorageItem> {
    let mut users: HashMap<&str, Owner> = HashMap::new();
    let mut volume_users: HashMap<&str, Owner> = HashMap::new();
    let mut containers: BTreeMap<Owner, i64> = BTreeMap::new();
    for container in df.containers.iter().flatten() {
        let Some(owner) = container_owner(container) else {
            continue;
        };
        *containers.entry(owner).or_default() += container.size_rw.unwrap_or(0).max(0);
        // An image both sides use stays with the platform, which needs it anyway.
        if let Some(id) = container.image_id.as_deref() {
            let current = users.entry(id).or_insert(owner);
            *current = (*current).max(owner);
        }
        for name in container
            .mounts
            .iter()
            .flatten()
            .filter_map(|mount| mount.name.as_deref())
        {
            volume_users.insert(name, owner);
        }
    }

    let mut images: BTreeMap<Owner, i64> = BTreeMap::new();
    let mut exclusive = 0_i64;
    for image in df.images.iter().flatten() {
        let size = exclusive_size(image);
        exclusive = exclusive.saturating_add(size);
        if let Some(owner) = image_owner(image, &users) {
            *images.entry(owner).or_default() += size;
        }
    }

    let mut found: Vec<StorageItem> = folders
        .data
        .iter()
        .map(|(name, bytes)| item("apps", "data", name, *bytes))
        .collect();
    found.push(item("apps", "app_volumes", "", folders.app_volumes));
    for (kind, totals) in [("images", images), ("containers", containers)] {
        found.extend(
            totals
                .into_iter()
                .map(|(owner, bytes)| item(owner.as_str(), kind, "", bytes)),
        );
    }
    found.push(item(
        "shared",
        "layers",
        "",
        df.layers_size.saturating_sub(exclusive),
    ));

    for volume in df.volumes.iter().flatten() {
        let bytes = volume.usage_data.as_ref().map_or(0, |usage| usage.size);
        let platform = volume.name.starts_with("ploydok_")
            || volume.name.starts_with("ploydok-health-")
            || volume
                .labels
                .get("com.docker.stack.namespace")
                .is_some_and(|value| value == PROJECT);
        if platform && volume.name.contains("buildkit") {
            found.push(item("build_cache", "buildkit", "", bytes));
        } else if platform && volume.name.ends_with("_registry-data") {
            // The same blobs, measured by the registry itself when it can.
            let bytes = registry.map_or(bytes, |usage| usage.total_bytes.max(bytes));
            found.push(item("platform", "registry", "", bytes));
        } else if platform {
            found.push(item("platform", "volume", &volume.name, bytes));
        } else if let Some(owner) = volume_users.get(volume.name.as_str()) {
            found.push(item(owner.as_str(), "volume", &volume.name, bytes));
        }
    }
    let docker_cache: i64 = df
        .build_cache
        .iter()
        .flatten()
        .filter(|cache| cache.shared == Some(false))
        .filter_map(|cache| cache.size)
        .sum();
    found.push(item("build_cache", "build_cache", "", docker_cache));

    found.retain(|item| item.bytes > 0);
    found
}

/// Allocated size of the data Docker does not measure, because Ploydok mounts
/// host folders and not Docker volumes. `None` when one of them is not measured.
pub(super) async fn folders() -> Option<Folders> {
    let (data, app_volumes) = tokio::join!(du(DATA_ROOT, true), du(APP_VOLUMES_ROOT, false));
    Some(Folders {
        data: data?,
        app_volumes: app_volumes?.first().map_or(0, |(_, bytes)| *bytes),
    })
}

async fn du(root: &str, per_folder: bool) -> Option<Vec<(String, i64)>> {
    if !Path::new(root).is_dir() {
        return Some(Vec::new());
    }
    let output = tokio::process::Command::new("du")
        .args([
            "-xk",
            "--max-depth",
            if per_folder { "1" } else { "0" },
            root,
        ])
        .kill_on_drop(true)
        .output();
    // The whole inventory has 30 seconds, and the cleanup needs it.
    match tokio::time::timeout(Duration::from_secs(20), output).await {
        // A database removes files while it is measured: `du` then exits with 1
        // and still prints every total.
        Ok(Ok(output)) => Some(parse_du(
            &String::from_utf8_lossy(&output.stdout),
            root,
            per_folder,
        )),
        Ok(Err(error)) => {
            tracing::warn!(%root, %error, "folder size unavailable");
            None
        }
        Err(_) => {
            tracing::warn!(%root, "folder size timed out");
            None
        }
    }
}

fn parse_du(output: &str, root: &str, per_folder: bool) -> Vec<(String, i64)> {
    output
        .lines()
        .filter_map(|line| {
            let (kib, path) = line.split_once('\t')?;
            let name = path.strip_prefix(root)?.trim_start_matches('/');
            (name.is_empty() != per_folder)
                .then(|| Some((name.to_string(), kib.parse::<i64>().ok()? * 1024)))?
        })
        .collect()
}

const MEMORY_FRESH: Duration = Duration::from_secs(15);
const MEMORY_EXPIRED: Duration = Duration::from_secs(60);

/// The last memory split. Open pages ask every two seconds, and reading every
/// container takes longer than the host measurement may wait.
#[derive(Default)]
pub(super) struct MemorySplit {
    latest: Mutex<Option<(Instant, Option<ContainerMemory>)>>,
    refreshing: AtomicBool,
}

impl MemorySplit {
    /// Answers at once and refreshes behind the answer. `None` until the first
    /// measurement, and when nobody asked for a while.
    pub(super) fn read(self: &Arc<Self>, docker: &bollard::Docker) -> Option<ContainerMemory> {
        let latest = *self.latest.lock().unwrap_or_else(PoisonError::into_inner);
        let age = latest.map(|(at, _)| at.elapsed());
        if age.is_none_or(|age| age >= MEMORY_FRESH) && !self.refreshing.swap(true, Relaxed) {
            let (split, docker) = (Arc::clone(self), docker.clone());
            tokio::spawn(async move {
                let measured = container_memory(&docker).await.unwrap_or_else(|error| {
                    tracing::warn!(%error, "container memory unavailable");
                    None
                });
                *split.latest.lock().unwrap_or_else(PoisonError::into_inner) =
                    Some((Instant::now(), measured));
                split.refreshing.store(false, Relaxed);
            });
        }
        latest
            .filter(|_| age.is_some_and(|age| age < MEMORY_EXPIRED))
            .and_then(|(_, memory)| memory)
    }
}

/// Memory of the running containers, without the page cache. `None` when one of
/// them cannot be read: a partial total would be charged to the system.
async fn container_memory(docker: &bollard::Docker) -> Result<Option<ContainerMemory>, Status> {
    let running = docker
        .list_containers(Some(ListContainersOptions::default()))
        .await
        .map_err(|e| bollard_err("list_containers", e))?;
    let owned: Vec<(String, Owner)> = running
        .into_iter()
        .filter_map(|container| Some((container.id.clone()?, container_owner(&container)?)))
        .collect();
    let samples: Vec<Option<(Owner, u64)>> = futures::stream::iter(owned)
        .map(|(id, owner)| async move {
            let options = StatsOptions {
                stream: false,
                one_shot: true,
            };
            match docker.stats(&id, Some(options)).next().await? {
                Ok(stats) => Some((owner, unreclaimable(stats.memory_stats.as_ref()?)?)),
                // Gone since the listing: it uses no memory any more.
                Err(bollard::errors::Error::DockerResponseServerError {
                    status_code: 404, ..
                }) => Some((owner, 0)),
                Err(_) => None,
            }
        })
        .buffer_unordered(16)
        .collect()
        .await;
    Ok(sum_memory(samples))
}

fn sum_memory(samples: Vec<Option<(Owner, u64)>>) -> Option<ContainerMemory> {
    let mut total = ContainerMemory::default();
    for sample in samples {
        let (owner, bytes) = sample?;
        match owner {
            Owner::Apps => total.apps_bytes += bytes,
            Owner::Platform => total.platform_bytes += bytes,
        }
    }
    Some(total)
}

fn unreclaimable(memory: &ContainerMemoryStats) -> Option<u64> {
    let counters = memory.stats.as_ref();
    let counter = |names: [&str; 2]| {
        names
            .iter()
            .find_map(|name| counters?.get(*name).copied())
            .unwrap_or(0)
    };
    let cache = counter(["inactive_file", "total_inactive_file"])
        + counter(["active_file", "total_active_file"])
        + counter(["slab_reclaimable", "slab_reclaimable"]);
    // Rootless cgroup v2 may only report the individual counters.
    let usage = match memory.usage {
        Some(usage) => usage,
        None => counters?.get("anon")? + counters?.get("file").copied().unwrap_or(0),
    };
    Some(usage.saturating_sub(cache))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn df(value: serde_json::Value) -> DiskUsage {
        serde_json::from_value(value).expect("disk usage")
    }

    fn image(id: &str, tag: &str, size: i64, shared: i64) -> serde_json::Value {
        serde_json::json!({
            "Id": id, "ParentId": "", "RepoTags": [tag], "RepoDigests": [], "Created": 0,
            "Size": size, "SharedSize": shared, "Labels": {}, "Containers": 1
        })
    }

    #[test]
    fn counts_each_byte_once_and_names_its_owner() {
        let usage = df(serde_json::json!({
            "LayersSize": 1000,
            "Images": [
                image("sha256:api", "127.0.0.1:5000/ploydok-api:c-amd64", 400, 100),
                image("sha256:app", "127.0.0.1:5000/app-abc:c", 300, 100),
                image("sha256:pg", "postgres:16-alpine", 200, 0),
                image("sha256:other", "someone/else:1", 100, 0),
            ],
            "Containers": [
                { "Id": "1", "ImageID": "sha256:pg", "SizeRw": 5,
                  "Labels": { "com.docker.stack.namespace": "ploydok" } },
                { "Id": "2", "ImageID": "sha256:pg", "SizeRw": 7,
                  "Labels": { "ploydok.kind": "database" } },
                { "Id": "3", "ImageID": "sha256:other", "SizeRw": 9, "Labels": {} },
            ],
            "Volumes": [
                { "Name": "ploydok_registry-data", "Driver": "local", "Mountpoint": "", "Labels": {},
                  "Scope": "local", "Options": {}, "UsageData": { "Size": 50, "RefCount": 1 } },
                { "Name": "ploydok_buildkit-rootless-cache", "Driver": "local", "Mountpoint": "",
                  "Labels": {}, "Scope": "local", "Options": {},
                  "UsageData": { "Size": 60, "RefCount": 1 } },
                { "Name": "foreign", "Driver": "local", "Mountpoint": "", "Labels": {},
                  "Scope": "local", "Options": {}, "UsageData": { "Size": 70, "RefCount": 0 } },
            ],
            "BuildCache": []
        }));
        let folders = Folders {
            data: vec![("ploydok-db-a".to_string(), 80)],
            app_volumes: 0,
        };
        let found: Vec<_> = items(&usage, &folders, None)
            .into_iter()
            .map(|item| (item.owner, item.kind, item.name, item.bytes))
            .collect();
        let expect = |owner: &str, kind: &str, name: &str, bytes: i64| {
            (owner.to_string(), kind.to_string(), name.to_string(), bytes)
        };
        assert_eq!(
            found,
            vec![
                expect("apps", "data", "ploydok-db-a", 80),
                expect("apps", "images", "", 200),
                expect("platform", "images", "", 500),
                expect("apps", "containers", "", 7),
                expect("platform", "containers", "", 5),
                // 1000 on disk, 800 exclusive to one image.
                expect("shared", "layers", "", 200),
                expect("platform", "registry", "", 50),
                expect("build_cache", "buildkit", "", 60),
            ]
        );
    }

    #[test]
    fn reads_du_totals() {
        let output = "4\t/data/a\n8\t/data/b\n12\t/data\n";
        assert_eq!(
            parse_du(output, "/data", true),
            vec![("a".to_string(), 4096), ("b".to_string(), 8192)]
        );
        assert_eq!(
            parse_du(output, "/data", false),
            vec![(String::new(), 12_288)]
        );
    }

    #[test]
    fn memory_leaves_the_page_cache_out() {
        let memory: ContainerMemoryStats = serde_json::from_value(serde_json::json!({
            "usage": 1000,
            "stats": { "inactive_file": 300, "active_file": 200, "slab_reclaimable": 50 }
        }))
        .expect("memory stats");
        assert_eq!(unreclaimable(&memory), Some(450));
    }

    #[test]
    fn an_unread_container_hides_the_split() {
        let read = Some((Owner::Apps, 10));
        assert_eq!(
            sum_memory(vec![read, Some((Owner::Platform, 5))]),
            Some(ContainerMemory {
                platform_bytes: 5,
                apps_bytes: 10
            })
        );
        assert_eq!(sum_memory(vec![read, None]), None);
    }
}
