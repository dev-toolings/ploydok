// SPDX-License-Identifier: AGPL-3.0-only

//! What a deleted app, marketplace service or managed database leaves on the host.

use std::collections::{HashMap, HashSet};

use bollard::{
    models::{ContainerCreateBody, ContainerSummary, HostConfig},
    query_parameters::{
        ListContainersOptions, RemoveContainerOptions, RemoveImageOptions, StartContainerOptions,
        WaitContainerOptions,
    },
    Docker,
};
use futures::StreamExt;
use ploydok_proto::agent::ServicePurgeRequest;
use tonic::Status;

use super::bollard_err;
use crate::validator::PurgeTarget;

/// Id of the container this process runs in, if any. Docker mounts files such
/// as `/etc/hostname` from a directory named after it.
fn own_container(mountinfo: &str) -> Option<&str> {
    mountinfo.split("/containers/").skip(1).find_map(|rest| {
        rest.get(..64)
            .filter(|id| id.chars().all(|c| c.is_ascii_hexdigit()))
    })
}

/// Paths are those of the Docker host, which the agent may not see itself. Its
/// own image is present and has `rm`, unlike the image of the service.
async fn erase_directory(docker: &Docker, root: &str, path: &str) -> Result<(), Status> {
    let mountinfo = std::fs::read_to_string("/proc/self/mountinfo").unwrap_or_default();
    let Some(id) = own_container(&mountinfo) else {
        return match tokio::fs::remove_dir_all(path).await {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
                Err(Status::internal(format!("data removal: {e}")))
            }
            _ => Ok(()),
        };
    };
    let image = docker
        .inspect_container(id, None)
        .await
        .map_err(|e| bollard_err("inspect agent container", e))?
        .image
        .ok_or_else(|| Status::internal("agent image is unknown"))?;
    erase_with(docker, &image, root, path).await
}

/// The parent of a directory, for a purge that erases the whole directory.
fn parent_of(path: &str) -> &str {
    path.rsplit_once('/').map_or("", |(parent, _)| parent)
}

/// `root` is mounted as it is: Docker would create it if it were missing.
async fn erase_with(docker: &Docker, image: &str, root: &str, path: &str) -> Result<(), Status> {
    let name = path
        .strip_prefix(root)
        .and_then(|rest| rest.strip_prefix('/'))
        .filter(|name| {
            !root.is_empty() && name.split('/').all(|part| !matches!(part, "" | "." | ".."))
        })
        .ok_or_else(|| Status::invalid_argument("invalid directory"))?;
    let helper = docker
        .create_container(
            None,
            ContainerCreateBody {
                image: Some(image.to_string()),
                entrypoint: Some(vec!["rm".into()]),
                cmd: Some(vec![
                    "-rf".into(),
                    "--one-file-system".into(),
                    "--".into(),
                    format!("/purge/{name}"),
                ]),
                user: Some("0".into()),
                labels: Some(HashMap::from([(
                    "ploydok.kind".into(),
                    "service-purge".into(),
                )])),
                host_config: Some(HostConfig {
                    binds: Some(vec![format!("{root}:/purge")]),
                    network_mode: Some("none".into()),
                    ..Default::default()
                }),
                ..Default::default()
            },
        )
        .await
        .map_err(|e| bollard_err("purge helper", e))?;
    let result = async {
        docker
            .start_container(&helper.id, None::<StartContainerOptions>)
            .await
            .map_err(|e| bollard_err("purge start", e))?;
        // A non-zero exit code is an error of the stream.
        docker
            .wait_container(&helper.id, None::<WaitContainerOptions>)
            .next()
            .await
            .ok_or_else(|| Status::internal("data removal did not finish"))?
            .map_err(|e| Status::internal(format!("data removal failed: {e}")))?;
        Ok(())
    }
    .await;
    let removed = docker
        .remove_container(
            &helper.id,
            Some(RemoveContainerOptions {
                force: true,
                v: true,
                ..Default::default()
            }),
        )
        .await;
    if let Err(e) = removed {
        tracing::warn!(error = %e, "purge helper left behind");
    }
    result
}

/// An image is only a cache: a failure is logged and never blocks a deletion.
async fn remove_unused_images(docker: &Docker, images: &[String]) -> Result<Vec<String>, Status> {
    if images.is_empty() {
        return Ok(Vec::new());
    }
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
    let mut removed = Vec::new();
    for image in images {
        let Ok(found) = docker.inspect_image(image).await else {
            continue;
        };
        if found.id.is_none_or(|id| used.contains(&id)) {
            continue;
        }
        match docker
            .remove_image(image, None::<RemoveImageOptions>, None)
            .await
        {
            Ok(_) => removed.push(image.clone()),
            Err(e) => tracing::warn!(error = %e, image, "service image kept"),
        }
    }
    Ok(removed)
}

fn is_mounted(sources: &[String], path: &str) -> bool {
    sources.iter().any(|source| {
        source
            .strip_prefix(path)
            .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
    })
}

/// Why the directory of a database cannot be erased yet. A stopped container
/// counts: it can start again on this data.
fn database_in_use(
    containers: &[ContainerSummary],
    request: &ServicePurgeRequest,
) -> Option<&'static str> {
    let owned = containers.iter().any(|container| {
        container
            .labels
            .as_ref()
            .and_then(|labels| labels.get("ploydok.db_id"))
            .is_some_and(|id| *id == request.database_id)
    });
    if owned {
        return Some("the database still has a container");
    }
    let sources: Vec<String> = containers
        .iter()
        .flat_map(|container| container.mounts.iter().flatten())
        .filter_map(|mount| mount.source.clone())
        .collect();
    is_mounted(&sources, &request.volume_root).then_some("a container still mounts this database")
}

async fn run_database(
    docker: &Docker,
    request: &ServicePurgeRequest,
) -> Result<Vec<String>, Status> {
    let containers = docker
        .list_containers(Some(ListContainersOptions {
            all: true,
            ..Default::default()
        }))
        .await
        .map_err(|e| bollard_err("list_containers", e))?;
    if let Some(reason) = database_in_use(&containers, request) {
        return Err(Status::failed_precondition(reason));
    }
    erase_directory(
        docker,
        parent_of(&request.volume_root),
        &request.volume_root,
    )
    .await?;
    remove_unused_images(docker, &request.images).await
}

pub(super) async fn run(
    docker: &Docker,
    request: &ServicePurgeRequest,
) -> Result<Vec<String>, Status> {
    if !request.database_id.is_empty() {
        return run_database(docker, request).await;
    }
    let running = docker
        .list_containers(Some(ListContainersOptions {
            filters: Some(HashMap::from([(
                "label".to_string(),
                vec![format!("ploydok.service_id={}", request.service_id)],
            )])),
            ..Default::default()
        }))
        .await
        .map_err(|e| bollard_err("list_containers", e))?;
    if !running.is_empty() {
        return Err(Status::failed_precondition(
            "the service still has running containers",
        ));
    }
    let root = parent_of(&request.volume_root);
    erase_directory(docker, root, &request.volume_root).await?;
    remove_unused_images(docker, &request.images).await
}

pub(super) async fn run_app(docker: &Docker, targets: &[PurgeTarget]) -> Result<(), Status> {
    let sources: Vec<String> = docker
        .list_containers(None::<ListContainersOptions>)
        .await
        .map_err(|e| bollard_err("list_containers", e))?
        .into_iter()
        .flat_map(|container| container.mounts.unwrap_or_default())
        .filter_map(|mount| mount.source)
        .collect();
    let paths: Vec<String> = targets
        .iter()
        .map(|target| format!("{}/{}", target.root, target.name))
        .collect();
    if paths.iter().any(|path| is_mounted(&sources, path)) {
        return Err(Status::failed_precondition(
            "a running container still uses these volumes",
        ));
    }
    for (target, path) in targets.iter().zip(&paths) {
        erase_directory(docker, &target.root, path).await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    #[test]
    fn the_agent_container_is_found_from_its_mounts() {
        let id = "b1137e03bd179a45ed70c77e8206690b8aa206c386e8ecb14fb60b85e880a4f8";
        let line = format!("1 2 0:1 /var/lib/docker/containers/{id}/hostname /etc/hostname rw");
        assert_eq!(own_container(&line), Some(id));
        assert_eq!(own_container("1 2 0:1 / / rw - ext4 /dev/sda1 rw"), None);
        assert_eq!(own_container("/containers/short"), None);
    }

    #[test]
    fn a_mounted_volume_is_found_and_its_neighbours_are_not() {
        let sources = ["/v/app/one".to_string(), "/v/app-2".to_string()];
        assert!(is_mounted(&sources, "/v/app"));
        assert!(is_mounted(&sources, "/v/app/one"));
        assert!(!is_mounted(&sources, "/v/app/two"));
        assert!(!is_mounted(&sources, "/v/ap"));
    }

    /// Needs Docker and `redis:7-alpine`.
    #[tokio::test]
    #[ignore]
    async fn an_app_purge_waits_for_containers_and_spares_other_apps() {
        let docker = Docker::connect_with_local_defaults().unwrap();
        let root = format!("/tmp/ploydok-app-purge-{}", std::process::id());
        for dir in ["app/one", "app/two", "app-2/one"] {
            std::fs::create_dir_all(format!("{root}/{dir}")).unwrap();
        }
        let target = |name: &str| {
            [PurgeTarget {
                root: root.clone(),
                name: name.into(),
            }]
        };
        let exists = |name: &str| std::path::Path::new(&format!("{root}/{name}")).exists();
        let started = Command::new("docker")
            .args(["run", "-d", "--rm", "-v", &format!("{root}/app/two:/data")])
            .args(["redis:7-alpine", "sleep", "60"])
            .output()
            .unwrap();
        let container = String::from_utf8(started.stdout).unwrap();
        let refused = run_app(&docker, &target("app")).await;
        let untouched = exists("app/one") && exists("app/two");
        let one = run_app(&docker, &target("app/one")).await;
        let only_one = !exists("app/one") && exists("app/two");
        Command::new("docker")
            .args(["rm", "-f", container.trim()])
            .output()
            .unwrap();
        let all = run_app(&docker, &target("app")).await;
        let spared = !exists("app") && exists("app-2/one");
        let _ = std::fs::remove_dir_all(&root);
        assert_eq!(refused.unwrap_err().code(), tonic::Code::FailedPrecondition);
        assert!(untouched && one.is_ok() && only_one);
        assert!(all.is_ok() && spared);
    }

    #[test]
    fn a_database_directory_waits_for_every_container_that_could_use_it() {
        let request = ServicePurgeRequest {
            database_id: "db1".into(),
            volume_root: "/v/ploydok-db-db1".into(),
            ..Default::default()
        };
        let in_use = |id: &str, source: &str| {
            let containers: Vec<ContainerSummary> = serde_json::from_value(serde_json::json!([{
                "State": "exited",
                "Labels": { "ploydok.db_id": id },
                "Mounts": [{ "Source": source }],
            }]))
            .unwrap();
            database_in_use(&containers, &request).is_some()
        };
        assert!(in_use("db1", "/elsewhere"));
        assert!(in_use("other", "/v/ploydok-db-db1"));
        assert!(in_use("other", "/v/ploydok-db-db1/data"));
        assert!(!in_use("other", "/v/ploydok-db-db10"));
        // The agent itself mounts the parent of every volume.
        assert!(!in_use("other", "/v"));
    }

    /// Needs Docker and `redis:7-alpine`.
    #[tokio::test]
    #[ignore]
    async fn a_database_purge_waits_for_a_stopped_container_and_spares_its_neighbour() {
        let docker = Docker::connect_with_local_defaults().unwrap();
        let root = format!("/tmp/ploydok-db-purge-{}", std::process::id());
        for dir in ["ploydok-db-one", "ploydok-db-one-more"] {
            std::fs::create_dir_all(format!("{root}/{dir}")).unwrap();
        }
        let request = ServicePurgeRequest {
            database_id: "one".into(),
            volume_root: format!("{root}/ploydok-db-one"),
            ..Default::default()
        };
        let created = Command::new("docker")
            .args(["create", "-v", &format!("{}:/data", request.volume_root)])
            .arg("redis:7-alpine")
            .output()
            .unwrap();
        let container = String::from_utf8(created.stdout).unwrap();
        let refused = run(&docker, &request).await;
        let kept = std::path::Path::new(&request.volume_root).exists();
        Command::new("docker")
            .args(["rm", "-f", container.trim()])
            .output()
            .unwrap();
        let erased = run(&docker, &request).await;
        let gone = !std::path::Path::new(&request.volume_root).exists();
        let spared = std::path::Path::new(&format!("{root}/ploydok-db-one-more")).exists();
        let _ = std::fs::remove_dir_all(&root);
        assert_eq!(refused.unwrap_err().code(), tonic::Code::FailedPrecondition);
        assert!(kept && erased.is_ok() && gone && spared);
    }

    /// Needs Docker, `redis:7-alpine` and `debian:bookworm-slim`.
    #[tokio::test]
    #[ignore]
    async fn only_the_service_directory_is_erased() {
        let docker = Docker::connect_with_local_defaults().unwrap();
        let root = format!("/tmp/ploydok-purge-{}", std::process::id());
        let shell = |script: &str| {
            let output = Command::new("docker")
                .args(["run", "--rm", "--entrypoint", "sh", "-v"])
                .args([&format!("{root}:/s"), "redis:7-alpine", "-c", script])
                .output()
                .unwrap();
            String::from_utf8(output.stdout).unwrap()
        };
        shell("mkdir -p /s/gone/data /s/kept; touch /s/gone/data/a /s/kept/b; chmod 0 /s/gone/data; ln -s ../kept /s/gone/link");
        let path = format!("{root}/gone");
        // The base of the published agent image.
        let image = "debian:bookworm-slim";
        erase_with(&docker, image, &root, &path).await.unwrap();
        // Erasing twice is not an error: a deletion can be retried.
        erase_with(&docker, image, &root, &path).await.unwrap();
        let left = shell("cd /s && find . -type f; ls -A /s; rm -rf /s/*");
        assert_eq!(left, "./kept/b\nkept\n");
        let _ = std::fs::remove_dir(&root);
    }
}
