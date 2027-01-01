// SPDX-License-Identifier: AGPL-3.0-only

//! Compose options and storage shared by the Docker and Swarm runtimes.
//!
//! Swarm refuses a bind mount whose source is missing, and the agent does not
//! see the host volume root. A helper container that is never started mounts
//! that root, and Docker's archive API writes into it. Docker resolves every
//! path inside the helper, so a link left by a workload cannot lead outside.

use std::collections::{HashMap, HashSet};

use bollard::{
    body_full,
    models::{
        ContainerCreateBody, HostConfig, Mount, MountTmpfsOptions, MountTypeEnum,
        MountVolumeOptions, MountVolumeOptionsDriverConfig, ResourcesUlimits,
        TaskSpecContainerSpec, TaskSpecContainerSpecPrivileges,
    },
    query_parameters::{
        ContainerArchiveInfoOptions, RemoveContainerOptions, UploadToContainerOptions,
    },
    Docker,
};
use ploydok_proto::agent::ComposeRuntime;
use tonic::Status;

use super::bollard_err;
use crate::validator::MARKETPLACE_VOLUME_ROOT_LABEL;

const STORAGE: &str = "/__ploydok_storage";

fn text(value: &str) -> Option<String> {
    (!value.is_empty()).then(|| value.to_string())
}

fn list<T: Clone>(values: &[T]) -> Option<Vec<T>> {
    (!values.is_empty()).then(|| values.to_vec())
}

fn tmpfs(runtime: &ComposeRuntime) -> impl Iterator<Item = Mount> + '_ {
    runtime.tmpfs.iter().map(|tmpfs| Mount {
        target: Some(tmpfs.container_path.clone()),
        typ: Some(MountTypeEnum::TMPFS),
        tmpfs_options: Some(MountTmpfsOptions {
            size_bytes: (tmpfs.size_bytes > 0).then_some(tmpfs.size_bytes),
            mode: Some(match tmpfs.mode {
                0 => 0o1777,
                mode => mode as i64,
            }),
            ..Default::default()
        }),
        ..Default::default()
    })
}

fn ulimits(runtime: &ComposeRuntime) -> Option<Vec<ResourcesUlimits>> {
    let limits: Vec<_> = runtime
        .ulimits
        .iter()
        .map(|limit| ResourcesUlimits {
            name: Some(limit.name.clone()),
            soft: Some(limit.soft),
            hard: Some(limit.hard),
        })
        .collect();
    (!limits.is_empty()).then_some(limits)
}

/// Swarm names the entrypoint `command` and the Compose command `args`.
pub(super) fn apply_service(spec: &mut TaskSpecContainerSpec, runtime: &ComposeRuntime) {
    spec.args = spec.command.take();
    spec.command = list(&runtime.entrypoint);
    spec.dir = text(&runtime.working_dir);
    spec.hostname = text(&runtime.hostname);
    spec.init = runtime.init.or(spec.init);
    spec.tty = runtime.tty.then_some(true);
    spec.open_stdin = runtime.open_stdin.then_some(true);
    spec.read_only = runtime.read_only.then_some(true);
    spec.stop_signal = text(&runtime.stop_signal);
    spec.ulimits = ulimits(runtime);
    spec.capability_drop = list(&runtime.cap_drop);
    spec.privileges = runtime
        .no_new_privileges
        .then(|| TaskSpecContainerSpecPrivileges {
            no_new_privileges: Some(true),
            ..Default::default()
        });
    if !runtime.tmpfs.is_empty() {
        spec.mounts
            .get_or_insert_with(Vec::new)
            .extend(tmpfs(runtime));
    }
}

pub(super) fn apply_container(body: &mut ContainerCreateBody, runtime: &ComposeRuntime) {
    body.entrypoint = list(&runtime.entrypoint);
    body.working_dir = text(&runtime.working_dir);
    body.hostname = text(&runtime.hostname);
    body.tty = runtime.tty.then_some(true);
    body.open_stdin = runtime.open_stdin.then_some(true);
    body.stop_signal = text(&runtime.stop_signal);
    let host = body.host_config.get_or_insert_with(Default::default);
    host.init = runtime.init.or(host.init);
    host.readonly_rootfs = runtime.read_only.then_some(true);
    host.ulimits = ulimits(runtime);
    host.cap_drop = list(&runtime.cap_drop);
    host.security_opt = runtime
        .no_new_privileges
        .then(|| vec!["no-new-privileges:true".into()]);
    if !runtime.tmpfs.is_empty() {
        host.mounts
            .get_or_insert_with(Vec::new)
            .extend(tmpfs(runtime));
    }
}

/// `(host_path, container_path)` of one bind mount.
pub(super) type Bind<'a> = (&'a str, &'a str);

/// Create the missing bind sources and configuration files of a workload.
/// Paths were validated against the declared root before this call.
pub(super) async fn prepare_storage(
    docker: &Docker,
    image: &str,
    labels: &HashMap<String, String>,
    binds: &[Bind<'_>],
    runtime: &ComposeRuntime,
) -> Result<(), Status> {
    if binds.is_empty() {
        return Ok(());
    }
    let root = labels
        .get(MARKETPLACE_VOLUME_ROOT_LABEL)
        .map(|root| root.trim_end_matches('/'))
        .ok_or_else(|| Status::invalid_argument("Compose storage requires a volume root"))?;
    prepare_under(docker, image, root, binds, runtime).await
}

/// Create the missing volume directories of an app that has no Compose file.
/// The API cannot: in production it does not see them. Swarm refuses a bind
/// mount whose source is missing. A new directory gets the content and the owner
/// the image has at that path, as a Docker volume would.
pub(super) async fn prepare_app_volumes(
    docker: &Docker,
    image: &str,
    binds: &[Bind<'_>],
) -> Result<(), Status> {
    // Every volume is `<app volumes>/<app id>/<volume id>`, checked before.
    let Some((root, _)) = binds.first().and_then(|(host, _)| host.rsplit_once('/')) else {
        return Ok(());
    };
    let runtime = ComposeRuntime {
        named_volume_paths: binds.iter().map(|(_, path)| path.to_string()).collect(),
        ..Default::default()
    };
    prepare_under(docker, image, root, binds, &runtime).await
}

async fn prepare_under(
    docker: &Docker,
    image: &str,
    root: &str,
    binds: &[Bind<'_>],
    runtime: &ComposeRuntime,
) -> Result<(), Status> {
    let relative = |path: &str| -> Result<String, Status> {
        path.strip_prefix(root)
            .and_then(|path| path.strip_prefix('/'))
            .map(str::to_string)
            .ok_or_else(|| Status::invalid_argument("Compose storage is outside its volume root"))
    };

    let helper = Helper::create(
        docker,
        image,
        HostConfig {
            binds: Some(vec![format!("{root}:{STORAGE}")]),
            ..Default::default()
        },
    )
    .await?;
    let created = helper
        .finish(async {
            let mut tar = tar::Builder::new(Vec::new());
            let mut files = HashSet::new();
            let mut empty = true;
            for file in &runtime.files {
                files.insert(file.host_path.as_str());
                let path = relative(&file.host_path)?;
                if helper.exists(&path).await? {
                    continue;
                }
                append(&mut tar, &path, Some(file.content.as_bytes()))?;
                empty = false;
            }
            let mut created = Vec::new();
            let mut seen = HashSet::new();
            for (host_path, container_path) in binds {
                if files.contains(host_path) || !seen.insert(*host_path) {
                    continue;
                }
                let path = relative(host_path)?;
                if helper.exists(&path).await? {
                    continue;
                }
                append(&mut tar, &path, None)?;
                empty = false;
                if runtime
                    .named_volume_paths
                    .iter()
                    .any(|p| p == container_path)
                {
                    created.push((*host_path, *container_path));
                }
            }
            if !empty {
                let data = tar
                    .into_inner()
                    .map_err(|e| Status::internal(format!("compose storage archive: {e}")))?;
                docker
                    .upload_to_container(
                        &helper.id,
                        Some(UploadToContainerOptions {
                            path: STORAGE.into(),
                            no_overwrite_dir_non_dir: Some("true".into()),
                            ..Default::default()
                        }),
                        body_full(data.into()),
                    )
                    .await
                    .map_err(|e| bollard_err("compose storage upload", e))?;
            }
            Ok(created)
        })
        .await?;
    if created.is_empty() {
        return Ok(());
    }

    // Docker copies the image content and its owner into an empty volume when
    // it creates the container. The volume is only a view of the bind source:
    // removing it with the helper keeps the data.
    let mounts = created
        .into_iter()
        .map(|(host_path, container_path)| Mount {
            target: Some(container_path.to_string()),
            typ: Some(MountTypeEnum::VOLUME),
            volume_options: Some(MountVolumeOptions {
                driver_config: Some(MountVolumeOptionsDriverConfig {
                    name: Some("local".into()),
                    options: Some(HashMap::from([
                        ("type".into(), "none".into()),
                        ("o".into(), "bind".into()),
                        ("device".into(), host_path.to_string()),
                    ])),
                }),
                ..Default::default()
            }),
            ..Default::default()
        })
        .collect();
    let seed = Helper::create(
        docker,
        image,
        HostConfig {
            mounts: Some(mounts),
            ..Default::default()
        },
    )
    .await?;
    seed.finish(async { Ok(()) }).await
}

fn append(
    tar: &mut tar::Builder<Vec<u8>>,
    path: &str,
    content: Option<&[u8]>,
) -> Result<(), Status> {
    let data = content.unwrap_or_default();
    let mut header = tar::Header::new_gnu();
    header.set_size(data.len() as u64);
    header.set_mode(if content.is_some() { 0o644 } else { 0o755 });
    header.set_entry_type(if content.is_some() {
        tar::EntryType::Regular
    } else {
        tar::EntryType::Directory
    });
    header.set_uid(0);
    header.set_gid(0);
    tar.append_data(&mut header, path, data)
        .map_err(|e| Status::invalid_argument(format!("compose storage path: {e}")))
}

struct Helper<'a> {
    docker: &'a Docker,
    id: String,
}

impl<'a> Helper<'a> {
    async fn create(docker: &'a Docker, image: &str, host: HostConfig) -> Result<Self, Status> {
        let created = docker
            .create_container(
                None,
                ContainerCreateBody {
                    image: Some(image.to_string()),
                    // Never started. Only images without a command need one.
                    cmd: Some(vec!["/".into()]),
                    labels: Some(HashMap::from([(
                        "ploydok.kind".into(),
                        "compose-storage".into(),
                    )])),
                    host_config: Some(HostConfig {
                        network_mode: Some("none".into()),
                        ..host
                    }),
                    ..Default::default()
                },
            )
            .await
            .map_err(|e| bollard_err("compose storage helper", e))?;
        Ok(Self {
            docker,
            id: created.id,
        })
    }

    async fn exists(&self, path: &str) -> Result<bool, Status> {
        match self
            .docker
            .get_container_archive_info(
                &self.id,
                Some(ContainerArchiveInfoOptions {
                    path: format!("{STORAGE}/{path}"),
                }),
            )
            .await
        {
            Ok(_) => Ok(true),
            Err(bollard::errors::Error::DockerResponseServerError {
                status_code: 404, ..
            }) => Ok(false),
            Err(e) => Err(bollard_err("compose storage lookup", e)),
        }
    }

    /// Run `work`, then remove the helper whatever the result.
    async fn finish<T>(
        &self,
        work: impl std::future::Future<Output = Result<T, Status>>,
    ) -> Result<T, Status> {
        let result = work.await;
        let removed = self
            .docker
            .remove_container(
                &self.id,
                Some(RemoveContainerOptions {
                    force: true,
                    v: true,
                    ..Default::default()
                }),
            )
            .await;
        let value = result?;
        removed.map_err(|e| bollard_err("compose storage cleanup", e))?;
        Ok(value)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ploydok_proto::agent::{ComposeFile, ComposeTmpfs, ComposeUlimit};

    #[test]
    fn the_compose_command_becomes_arguments_of_the_entrypoint() {
        let mut spec = TaskSpecContainerSpec {
            command: Some(vec!["server".into()]),
            init: Some(true),
            ..Default::default()
        };
        apply_service(&mut spec, &ComposeRuntime::default());
        assert_eq!(spec.args, Some(vec!["server".into()]));
        assert_eq!(spec.command, None);
        assert_eq!(spec.init, Some(true));
        assert_eq!((spec.read_only, spec.privileges), (None, None));

        let runtime = ComposeRuntime {
            entrypoint: vec!["sh".into(), "/start.sh".into()],
            init: Some(false),
            read_only: true,
            no_new_privileges: true,
            tmpfs: vec![ComposeTmpfs {
                container_path: "/dev/shm".into(),
                size_bytes: 1024,
                mode: 0,
            }],
            ulimits: vec![ComposeUlimit {
                name: "nofile".into(),
                soft: 1,
                hard: 2,
            }],
            ..Default::default()
        };
        let mut spec = TaskSpecContainerSpec::default();
        apply_service(&mut spec, &runtime);
        assert_eq!(spec.command, Some(runtime.entrypoint.clone()));
        assert_eq!((spec.args, spec.init), (None, Some(false)));
        assert_eq!(spec.privileges.unwrap().no_new_privileges, Some(true));
        assert_eq!(spec.ulimits.unwrap()[0].hard, Some(2));
        let options = spec.mounts.unwrap()[0].tmpfs_options.clone().unwrap();
        assert_eq!(
            (options.size_bytes, options.mode),
            (Some(1024), Some(0o1777))
        );
    }

    /// Needs Docker and `redis:7-alpine`, whose `/data` belongs to uid 999.
    #[tokio::test]
    #[ignore]
    async fn an_app_volume_is_created_once_with_the_image_owner() {
        let docker = Docker::connect_with_local_defaults().unwrap();
        let image = "redis:7-alpine";
        let base = format!("/tmp/ploydok-app-volumes-{}", std::process::id());
        // The directory of the app is missing too, as before its first start.
        let (data, other) = (format!("{base}/app/one"), format!("{base}/app/two"));
        let binds = [(data.as_str(), "/data"), (other.as_str(), "/other")];
        let shell = |script: &str| {
            let output = std::process::Command::new("docker")
                .args(["run", "--rm", "--entrypoint", "sh", "-v"])
                .args([&format!("{base}:/s"), image, "-c", script])
                .output()
                .unwrap();
            String::from_utf8(output.stdout).unwrap()
        };
        let state = "stat -c '%n %u' /s/app/one /s/app/two; cat /s/app/one/k 2>/dev/null";
        prepare_app_volumes(&docker, image, &binds).await.unwrap();
        let first = shell(state);
        shell("echo kept >/s/app/one/k; chown 1234 /s/app/one");
        prepare_app_volumes(&docker, image, &binds).await.unwrap();
        let second = shell(state);
        shell("rm -rf /s/app");
        let _ = std::fs::remove_dir(&base);
        assert_eq!(first, "/s/app/one 999\n/s/app/two 0\n");
        assert_eq!(second, "/s/app/one 1234\n/s/app/two 0\nkept\n");
        assert!(prepare_app_volumes(&docker, image, &[]).await.is_ok());
    }

    /// Needs Docker and `redis:7-alpine`, whose `/data` belongs to uid 999.
    #[tokio::test]
    #[ignore]
    async fn storage_is_created_once_with_the_image_owner() {
        let docker = Docker::connect_with_local_defaults().unwrap();
        let image = "redis:7-alpine";
        let root = format!("/tmp/ploydok-compose-storage-{}", std::process::id());
        let labels = HashMap::from([(MARKETPLACE_VOLUME_ROOT_LABEL.to_string(), root.clone())]);
        let (data, bind, conf) = (
            format!("{root}/data"),
            format!("{root}/bind"),
            format!("{root}/.files/conf/a.conf"),
        );
        let binds = [
            (data.as_str(), "/data"),
            (bind.as_str(), "/bind"),
            (conf.as_str(), "/a.conf"),
        ];
        let runtime = |content: &str| ComposeRuntime {
            named_volume_paths: vec!["/data".into()],
            files: vec![ComposeFile {
                host_path: conf.clone(),
                content: content.into(),
            }],
            ..Default::default()
        };
        // Runs a shell on the storage root and returns its output.
        let shell = |script: String| {
            let mount = format!("{root}:/s");
            let output = std::process::Command::new("docker")
                .args(["run", "--rm", "--entrypoint", "sh", "-v", &mount, image])
                .args(["-c", &script])
                .output()
                .unwrap();
            String::from_utf8(output.stdout).unwrap()
        };
        prepare_storage(&docker, image, &labels, &binds, &runtime("first $x\n"))
            .await
            .unwrap();
        let state =
            "stat -c '%u %a' /s/data /s/bind /s/.files/conf/a.conf; cat /s/.files/conf/a.conf";
        let first = shell(state.into());
        // A later start keeps the data, its owner and an edited file.
        shell("echo kept >/s/data/k; chmod 700 /s/data; echo edited >/s/.files/conf/a.conf".into());
        prepare_storage(&docker, image, &labels, &binds, &runtime("second"))
            .await
            .unwrap();
        let second = shell(format!("{state}; cat /s/data/k"));
        // A link planted by a workload cannot make the agent write outside.
        shell("rm -rf /s/.files; ln -s /etc /s/.files".into());
        let _ = prepare_storage(&docker, image, &labels, &binds, &runtime("escape")).await;
        shell("rm -rf /s/* /s/.files".into());
        assert_eq!(first, "999 755\n0 755\n0 644\nfirst $x\n");
        assert_eq!(second, "999 700\n0 755\n0 644\nedited\nkept\n");
        assert!(!std::path::Path::new("/etc/conf/a.conf").exists());
    }
}
