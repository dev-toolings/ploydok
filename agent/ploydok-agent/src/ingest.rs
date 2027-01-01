// SPDX-License-Identifier: AGPL-3.0-only
//
// Hard caps on untrusted blobs the agent loads into memory: Dockerfiles,
// image-build contexts, Compose file contents, and inbound gRPC messages.

use ploydok_proto::agent::{ComposeRuntime, ImageBuildRequest};
use tonic::Status;

/// Dockerfile body. Larger files are rejected before the tar is built.
pub const MAX_DOCKERFILE_BYTES: usize = 1024 * 1024;
/// Sum of Dockerfile + every context file.
pub const MAX_BUILD_CONTEXT_BYTES: usize = 8 * 1024 * 1024;
/// Sum of Compose file contents on create/update.
pub const MAX_COMPOSE_INGEST_BYTES: usize = 4 * 1024 * 1024;
/// Tonic inbound message cap. Must stay above the ingest caps and restore chunks.
pub const MAX_GRPC_DECODE_BYTES: usize = 16 * 1024 * 1024;

pub fn check_image_build(req: &ImageBuildRequest) -> Result<(), Status> {
    if req.dockerfile.len() > MAX_DOCKERFILE_BYTES {
        return Err(Status::invalid_argument(format!(
            "dockerfile exceeds {MAX_DOCKERFILE_BYTES} bytes"
        )));
    }
    let mut total = req.dockerfile.len();
    for (path, content) in &req.context {
        total = total.saturating_add(content.len());
        if total > MAX_BUILD_CONTEXT_BYTES {
            return Err(Status::invalid_argument(format!(
                "build context exceeds {MAX_BUILD_CONTEXT_BYTES} bytes (at {path})"
            )));
        }
    }
    Ok(())
}

pub fn check_compose_runtime(runtime: Option<&ComposeRuntime>) -> Result<(), Status> {
    let Some(runtime) = runtime else {
        return Ok(());
    };
    let mut total = 0usize;
    for file in &runtime.files {
        total = total.saturating_add(file.content.len());
        if total > MAX_COMPOSE_INGEST_BYTES {
            return Err(Status::invalid_argument(format!(
                "compose files exceed {MAX_COMPOSE_INGEST_BYTES} bytes"
            )));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    #[test]
    fn rejects_oversized_dockerfile() {
        let req = ImageBuildRequest {
            tag: "ploydok-app:1".into(),
            dockerfile: vec![b'A'; MAX_DOCKERFILE_BYTES + 1],
            context: HashMap::new(),
            build_args: HashMap::new(),
        };
        let err = check_image_build(&req).unwrap_err();
        assert_eq!(err.code(), tonic::Code::InvalidArgument);
    }

    #[test]
    fn rejects_oversized_context() {
        let req = ImageBuildRequest {
            tag: "ploydok-app:1".into(),
            dockerfile: b"FROM scratch".to_vec(),
            context: HashMap::from([("blob".into(), vec![0; MAX_BUILD_CONTEXT_BYTES])]),
            build_args: HashMap::new(),
        };
        assert!(check_image_build(&req).is_err());
    }

    #[test]
    fn accepts_small_build() {
        let req = ImageBuildRequest {
            tag: "ploydok-app:1".into(),
            dockerfile: b"FROM scratch".to_vec(),
            context: HashMap::from([("app".into(), b"ok".to_vec())]),
            build_args: HashMap::new(),
        };
        assert!(check_image_build(&req).is_ok());
    }

    #[test]
    fn rejects_oversized_compose_files() {
        let runtime = ComposeRuntime {
            files: vec![ploydok_proto::agent::ComposeFile {
                host_path: "/var/lib/ploydok/volumes/x/a".into(),
                content: "x".repeat(MAX_COMPOSE_INGEST_BYTES + 1),
            }],
            ..Default::default()
        };
        assert!(check_compose_runtime(Some(&runtime)).is_err());
    }
}
