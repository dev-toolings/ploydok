// SPDX-License-Identifier: AGPL-3.0-only
//! Who uses the disk and the memory of the host: the applications, Ploydok or
//! the build cache. Each byte is counted once. Nothing is split by a guess.

use std::collections::{BTreeMap, HashMap};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering::Relaxed};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use bollard::models::{ContainerSummary, ImageSummary};
use bollard::query_parameters::{ListContainersOptions, StatsOptions};
use futures::StreamExt;
use ploydok_proto::agent::{ContainerMemory, MemoryItem, RegistryUsage, StorageItem};
use tonic::Status;

use super::bollard_err;
use super::cleanup::DiskUsage;

pub(super) const PROJECT: &str = "ploydok";
/// Data of the managed databases and services, one folder each.
const DATA_ROOT: &str = "/var/lib/ploydok/volumes";
const APP_VOLUMES_ROOT: &str = "/var/lib/ploydok/app-volumes";
/// The cgroup tree of the host, mounted read-only.
const HOST_CGROUP: &str = "/var/lib/ploydok/host-cgroup";
pub(super) const PLATFORM_IMAGES: [&str; 4] = [
    "ploydok-api",
    "ploydok-web",
    "ploydok-agent",
    "ploydok-caddy",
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
pub(super) fn repository(reference: &str) -> &str {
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

/// Versions of one image are added together: the reader looks for the app.
fn image_name(image: &ImageSummary) -> String {
    image
        .repo_tags
        .iter()
        .chain(image.repo_digests.iter())
        .map(|reference| repository(reference))
        .find(|name| !name.starts_with('<'))
        .unwrap_or_default()
        .to_string()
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
    /// One folder per application.
    pub app_volumes: Vec<(String, i64)>,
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

    let mut images: BTreeMap<(Owner, String), i64> = BTreeMap::new();
    let mut exclusive = 0_i64;
    for image in df.images.iter().flatten() {
        let size = exclusive_size(image);
        exclusive = exclusive.saturating_add(size);
        if let Some(owner) = image_owner(image, &users) {
            *images.entry((owner, image_name(image))).or_default() += size;
        }
    }

    let mut found: Vec<StorageItem> = folders
        .data
        .iter()
        .map(|(name, bytes)| item("apps", "data", name, *bytes))
        .collect();
    found.extend(
        folders
            .app_volumes
            .iter()
            .map(|(name, bytes)| item("apps", "app_volumes", name, *bytes)),
    );
    found.extend(
        images
            .iter()
            .map(|((owner, name), bytes)| item(owner.as_str(), "images", name, *bytes)),
    );
    found.extend(
        containers
            .into_iter()
            .map(|(owner, bytes)| item(owner.as_str(), "containers", "", bytes)),
    );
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
    let (data, app_volumes) = tokio::join!(du(DATA_ROOT), du(APP_VOLUMES_ROOT));
    Some(Folders {
        data: data?,
        app_volumes: app_volumes?,
    })
}

async fn du(root: &str) -> Option<Vec<(String, i64)>> {
    if !Path::new(root).is_dir() {
        return Some(Vec::new());
    }
    let output = tokio::process::Command::new("du")
        .args(["-xk", "--max-depth", "1", root])
        .kill_on_drop(true)
        .output();
    // The whole inventory has 30 seconds, and the cleanup needs it.
    match tokio::time::timeout(Duration::from_secs(20), output).await {
        // A database removes files while it is measured: `du` then exits with 1
        // and still prints every total.
        Ok(Ok(output)) => Some(parse_du(&String::from_utf8_lossy(&output.stdout), root)),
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

fn parse_du(output: &str, root: &str) -> Vec<(String, i64)> {
    output
        .lines()
        .filter_map(|line| {
            let (kib, path) = line.split_once('\t')?;
            let name = path.strip_prefix(root)?.strip_prefix('/')?;
            Some((name.to_string(), kib.parse::<i64>().ok()? * 1024))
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
        let latest = self
            .latest
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone();
        let age = latest.as_ref().map(|(at, _)| at.elapsed());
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
    let owned: Vec<(String, MemoryItem)> = running
        .into_iter()
        .filter_map(|container| Some((container.id.clone()?, memory_item(&container)?)))
        .collect();
    let samples: Vec<Option<MemoryItem>> = futures::stream::iter(owned)
        .map(|(id, item)| async move {
            let options = StatsOptions {
                stream: false,
                one_shot: true,
            };
            match docker.stats(&id, Some(options)).next().await? {
                Ok(stats) => {
                    let memory = stats.memory_stats.as_ref()?;
                    let bytes = unreclaimable(memory.usage, memory.stats.as_ref()?)?;
                    Some(MemoryItem { bytes, ..item })
                }
                // Gone since the listing: it uses no memory any more.
                Err(bollard::errors::Error::DockerResponseServerError {
                    status_code: 404, ..
                }) => Some(item),
                Err(_) => None,
            }
        })
        .buffer_unordered(16)
        .collect()
        .await;
    let mut total = sum_memory(samples);
    if let Some(total) = total.as_mut() {
        total.items.extend(host_memory(Path::new(HOST_CGROUP)));
        let reserve = std::fs::read_to_string("/proc/meminfo")
            .ok()
            .and_then(|meminfo| linux_reserve(&meminfo));
        total
            .items
            .extend(reserve.map(|bytes| system_item("reserve", String::new(), bytes)));
    }
    Ok(total)
}

fn memory_item(container: &ContainerSummary) -> Option<MemoryItem> {
    let owner = container_owner(container)?;
    let labels = container.labels.as_ref()?;
    let label = |keys: &[&str]| {
        keys.iter()
            .find_map(|key| labels.get(*key))
            .cloned()
            .unwrap_or_default()
    };
    let service = label(&[
        "com.docker.swarm.service.name",
        "com.docker.compose.service",
    ]);
    let name = if service.is_empty() {
        let names = container.names.as_ref()?;
        names.first()?.trim_start_matches('/').to_string()
    } else {
        service
    };
    let apps = owner == Owner::Apps;
    Some(MemoryItem {
        owner: owner.as_str().to_string(),
        kind: if apps {
            label(&["ploydok.kind"])
        } else {
            "platform".to_string()
        },
        // A managed database repeats its own id in `ploydok.app_id`.
        resource_id: if apps {
            label(&["ploydok.db_id", "ploydok.service_id", "ploydok.app_id"])
        } else {
            String::new()
        },
        name,
        bytes: 0,
        count: 1,
    })
}

fn sum_memory(samples: Vec<Option<MemoryItem>>) -> Option<ContainerMemory> {
    let mut total = ContainerMemory::default();
    let mut items: BTreeMap<(String, String), MemoryItem> = BTreeMap::new();
    for sample in samples {
        let sample = sample?;
        if sample.owner == Owner::Apps.as_str() {
            total.apps_bytes += sample.bytes;
        } else {
            total.platform_bytes += sample.bytes;
        }
        items
            .entry((sample.owner.clone(), sample.name.clone()))
            .and_modify(|item| {
                item.bytes += sample.bytes;
                item.count += 1;
            })
            .or_insert(sample);
    }
    total.items = items.into_values().collect();
    Some(total)
}

/// The Docker engine and the other services of the host. Empty without the
/// mount, on cgroup v1 or without systemd: the rest then stays one figure.
fn host_memory(root: &Path) -> Vec<MemoryItem> {
    let units = std::fs::read_dir(root.join("system.slice"))
        .into_iter()
        .flatten()
        .filter_map(|entry| entry.ok()?.file_name().into_string().ok())
        // Containers are `docker-<id>.scope`, already counted one by one.
        .filter(|name| name.ends_with(".service"))
        .map(|name| (root.join("system.slice").join(&name), name))
        .chain(["user.slice", "init.scope"].map(|name| (root.join(name), name.to_string())));
    units
        .filter_map(|(path, name)| {
            let usage = std::fs::read_to_string(path.join("memory.current")).ok()?;
            let stat = std::fs::read_to_string(path.join("memory.stat")).ok()?;
            let counters = stat
                .lines()
                .filter_map(|line| {
                    let (key, value) = line.split_once(' ')?;
                    Some((key.to_string(), value.parse().ok()?))
                })
                .collect();
            let bytes = unreclaimable(usage.trim().parse().ok(), &counters)?;
            Some(system_item("host", name, bytes))
        })
        .filter(|item| item.bytes > 0)
        .collect()
}

/// What `MemAvailable` leaves out although no process uses it: the free pages
/// and the part of the cache that Linux keeps for itself.
fn linux_reserve(meminfo: &str) -> Option<u64> {
    let kib = |key: &str| {
        meminfo
            .lines()
            .find_map(|line| line.strip_prefix(key)?.strip_prefix(':'))?
            .trim()
            .trim_end_matches(" kB")
            .parse::<u64>()
            .ok()
    };
    let cache = kib("Active(file)")? + kib("Inactive(file)")? + kib("SReclaimable")?;
    (kib("MemFree")? + cache)
        .checked_sub(kib("MemAvailable")?)
        .map(|reserve| reserve * 1024)
}

fn system_item(kind: &str, name: String, bytes: u64) -> MemoryItem {
    MemoryItem {
        owner: "system".to_string(),
        kind: kind.to_string(),
        resource_id: String::new(),
        name,
        bytes,
        count: 1,
    }
}

fn unreclaimable(usage: Option<u64>, counters: &HashMap<String, u64>) -> Option<u64> {
    let counter = |names: [&str; 2]| {
        names
            .iter()
            .find_map(|name| counters.get(*name).copied())
            .unwrap_or(0)
    };
    let cache = counter(["inactive_file", "total_inactive_file"])
        + counter(["active_file", "total_active_file"])
        + counter(["slab_reclaimable", "slab_reclaimable"]);
    // Rootless cgroup v2 may only report the individual counters.
    let usage = match usage {
        Some(usage) => usage,
        None => counters.get("anon")? + counters.get("file").copied().unwrap_or(0),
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
            app_volumes: vec![("abc".to_string(), 3)],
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
                expect("apps", "app_volumes", "abc", 3),
                expect("apps", "images", "app-abc", 200),
                expect("platform", "images", "ploydok-api", 300),
                expect("platform", "images", "postgres", 200),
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
            parse_du(output, "/data"),
            vec![("a".to_string(), 4096), ("b".to_string(), 8192)]
        );
    }

    #[test]
    fn memory_leaves_the_page_cache_out() {
        let counters = [
            ("inactive_file", 300),
            ("active_file", 200),
            ("slab_reclaimable", 50),
        ]
        .map(|(key, value)| (key.to_string(), value))
        .into();
        assert_eq!(unreclaimable(Some(1000), &counters), Some(450));
    }

    #[test]
    fn separates_what_linux_keeps_for_itself() {
        // Read on the production server: 290 MiB.
        let meminfo = "MemTotal: 6067364 kB\nMemFree: 1124136 kB\nMemAvailable: 4592152 kB\n\
                       Active(file): 952424 kB\nInactive(file): 2238428 kB\nSReclaimable: 574680 kB\n";
        assert_eq!(linux_reserve(meminfo), Some(297_516 * 1024));
        assert_eq!(linux_reserve("MemFree: 1 kB\n"), None);
    }

    fn sample(labels: serde_json::Value, bytes: u64) -> MemoryItem {
        let container = serde_json::from_value(serde_json::json!({
            "Id": "1", "Names": ["/standalone"], "Labels": labels
        }))
        .expect("container");
        MemoryItem {
            bytes,
            ..memory_item(&container).expect("owned container")
        }
    }

    #[test]
    fn names_each_container_and_merges_replicas() {
        let web = || {
            serde_json::json!({
                "com.docker.stack.namespace": "ploydok", "com.docker.swarm.service.name": "ploydok_web"
            })
        };
        let database = serde_json::json!({
            "ploydok.kind": "database", "ploydok.db_id": "DB", "ploydok.app_id": "DB"
        });
        let memory = sum_memory(vec![
            Some(sample(web(), 5)),
            Some(sample(web(), 7)),
            Some(sample(database, 10)),
        ])
        .expect("every container read");
        assert_eq!((memory.platform_bytes, memory.apps_bytes), (12, 10));
        let found: Vec<_> = memory
            .items
            .iter()
            .map(|i| {
                (
                    i.kind.as_str(),
                    i.resource_id.as_str(),
                    i.name.as_str(),
                    i.bytes,
                    i.count,
                )
            })
            .collect();
        assert_eq!(
            found,
            vec![
                ("database", "DB", "standalone", 10, 1),
                ("platform", "", "ploydok_web", 12, 2),
            ]
        );
        // A partial total would be charged to the system.
        assert_eq!(sum_memory(vec![Some(sample(web(), 5)), None]), None);
    }

    #[test]
    fn reads_the_services_of_the_host_and_not_its_containers() {
        let root = std::env::temp_dir().join(format!("ploydok-cgroup-{}", std::process::id()));
        assert!(host_memory(&root).is_empty());
        for (unit, usage) in [
            ("system.slice/docker.service", 1000),
            ("system.slice/docker-abc.scope", 5000),
            ("init.scope", 60),
        ] {
            let dir = root.join(unit);
            std::fs::create_dir_all(&dir).expect("unit");
            std::fs::write(dir.join("memory.current"), format!("{usage}\n")).expect("usage");
            std::fs::write(dir.join("memory.stat"), "anon 1\ninactive_file 50\n").expect("stat");
        }
        let found: Vec<_> = host_memory(&root)
            .into_iter()
            .map(|item| (item.owner, item.name, item.bytes))
            .collect();
        std::fs::remove_dir_all(&root).expect("cleanup");
        assert_eq!(
            found,
            vec![
                ("system".to_string(), "docker.service".to_string(), 950),
                ("system".to_string(), "init.scope".to_string(), 10),
            ]
        );
    }
}
