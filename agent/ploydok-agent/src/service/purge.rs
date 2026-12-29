// SPDX-License-Identifier: AGPL-3.0-only

//! What a deleted marketplace service leaves on the host.

use std::collections::{HashMap, HashSet};

use bollard::{
    models::{ContainerCreateBody, HostConfig},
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
async fn erase_directory(docker: &Docker, path: &str) -> Result<(), Status> {
    let mountinfo = std::fs::read_to_string("/proc/self/mountinfo").unwrap_or_default();
    let Some(id) = own_container(&mountinfo) else {
        return match tokio::fs::remove_dir_all(path).await {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
                Err(Status::internal(format!("service data removal: {e}")))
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
    erase_with(docker, &image, path).await
}

async fn erase_with(docker: &Docker, image: &str, path: &str) -> Result<(), Status> {
    let (parent, name) = path
        .rsplit_once('/')
        .filter(|(parent, name)| !parent.is_empty() && !matches!(*name, "" | "." | ".."))
        .ok_or_else(|| Status::invalid_argument("invalid service directory"))?;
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
                    binds: Some(vec![format!("{parent}:/purge")]),
                    network_mode: Some("none".into()),
                    ..Default::default()
                }),
                ..Default::default()
            },
        )
        .await
        .map_err(|e| bollard_err("service purge helper", e))?;
    let result = async {
        docker
            .start_container(&helper.id, None::<StartContainerOptions>)
            .await
            .map_err(|e| bollard_err("service purge start", e))?;
        // A non-zero exit code is an error of the stream.
        docker
            .wait_container(&helper.id, None::<WaitContainerOptions>)
            .next()
            .await
            .ok_or_else(|| Status::internal("service data removal did not finish"))?
            .map_err(|e| Status::internal(format!("service data removal failed: {e}")))?;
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
        tracing::warn!(error = %e, "service purge helper left behind");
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

pub(super) async fn run(
    docker: &Docker,
    request: &ServicePurgeRequest,
) -> Result<Vec<String>, Status> {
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
    erase_directory(docker, &request.volume_root).await?;
    remove_unused_images(docker, &request.images).await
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
        erase_with(&docker, image, &path).await.unwrap();
        // Erasing twice is not an error: a deletion can be retried.
        erase_with(&docker, image, &path).await.unwrap();
        let left = shell("cd /s && find . -type f; ls -A /s; rm -rf /s/*");
        assert_eq!(left, "./kept/b\nkept\n");
        let _ = std::fs::remove_dir(&root);
    }
}
