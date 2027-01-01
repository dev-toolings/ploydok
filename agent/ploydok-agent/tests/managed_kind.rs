// SPDX-License-Identifier: AGPL-3.0-only

use ploydok_agent::service::managed_kind_allows_rpc;

#[test]
fn unlabeled_containers_are_never_operable() {
    assert!(!managed_kind_allows_rpc(None, true));
    assert!(!managed_kind_allows_rpc(Some(""), true));
    assert!(!managed_kind_allows_rpc(Some("   "), false));
}

#[test]
fn workload_rpcs_refuse_infra_and_accept_managed_kinds() {
    assert!(!managed_kind_allows_rpc(Some("infra"), false));
    for kind in [
        "app",
        "database",
        "service",
        "preview",
        "hook",
        "scheduled-job",
    ] {
        assert!(
            managed_kind_allows_rpc(Some(kind), false),
            "{kind} must stay reachable"
        );
    }
}

#[test]
fn logs_and_health_inspect_may_touch_infra() {
    assert!(managed_kind_allows_rpc(Some("infra"), true));
    assert!(managed_kind_allows_rpc(Some("app"), true));
}
