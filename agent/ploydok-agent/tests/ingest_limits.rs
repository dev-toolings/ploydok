// SPDX-License-Identifier: AGPL-3.0-only

use std::collections::HashMap;

use ploydok_agent::ingest::{
    check_compose_runtime, check_image_build, MAX_BUILD_CONTEXT_BYTES, MAX_COMPOSE_INGEST_BYTES,
    MAX_DOCKERFILE_BYTES,
};
use ploydok_proto::agent::{ComposeFile, ComposeRuntime, ImageBuildRequest};

#[test]
fn image_build_caps_dockerfile_and_context() {
    let ok = ImageBuildRequest {
        tag: "ploydok-app:1".into(),
        dockerfile: b"FROM scratch".to_vec(),
        context: HashMap::new(),
        build_args: HashMap::new(),
    };
    assert!(check_image_build(&ok).is_ok());

    let mut huge_docker = ok.clone();
    huge_docker.dockerfile = vec![0; MAX_DOCKERFILE_BYTES + 1];
    assert!(check_image_build(&huge_docker).is_err());

    let mut huge_context = ok;
    huge_context
        .context
        .insert("blob".into(), vec![0; MAX_BUILD_CONTEXT_BYTES]);
    assert!(check_image_build(&huge_context).is_err());
}

#[test]
fn compose_ingest_caps_file_contents() {
    let runtime = ComposeRuntime {
        files: vec![ComposeFile {
            host_path: "/var/lib/ploydok/volumes/app/a".into(),
            content: "ok".into(),
        }],
        ..Default::default()
    };
    assert!(check_compose_runtime(Some(&runtime)).is_ok());

    let oversized = ComposeRuntime {
        files: vec![ComposeFile {
            host_path: "/var/lib/ploydok/volumes/app/a".into(),
            content: "x".repeat(MAX_COMPOSE_INGEST_BYTES + 1),
        }],
        ..Default::default()
    };
    assert!(check_compose_runtime(Some(&oversized)).is_err());
}
