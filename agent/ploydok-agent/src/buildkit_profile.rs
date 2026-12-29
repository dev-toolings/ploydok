// SPDX-License-Identifier: AGPL-3.0-only
//
// Swarm BuildKit security profile.
//
// The rootless BuildKit worker needs AppArmor and seccomp relaxed (the same
// profile the Compose descriptor gets through `security_opt`). Swarm ignores
// `security_opt`, and `docker stack deploy` resets the service privileges on
// every deploy, so the agent reapplies them to the single Ploydok infra
// service labelled `ploydok.component=buildkitd`. Nothing else is touched.

use std::collections::HashMap;
use std::time::Duration;

use bollard::models::{
    ServiceSpec, TaskSpecContainerSpecPrivileges, TaskSpecContainerSpecPrivilegesAppArmor,
    TaskSpecContainerSpecPrivilegesAppArmorModeEnum, TaskSpecContainerSpecPrivilegesSeccomp,
    TaskSpecContainerSpecPrivilegesSeccompModeEnum,
};
use bollard::query_parameters::{InspectServiceOptions, ListServicesOptions};
use tokio::time::{interval, MissedTickBehavior};
use tracing::{info, warn};

const BUILDKIT_LABELS: [&str; 2] = ["ploydok.kind=infra", "ploydok.component=buildkitd"];
const RECONCILE_PERIOD: Duration = Duration::from_secs(30);

/// True when the service still runs under Docker's default AppArmor or seccomp profile.
pub fn needs_relaxed_profile(spec: &ServiceSpec) -> bool {
    let privileges = spec
        .task_template
        .as_ref()
        .and_then(|task| task.container_spec.as_ref())
        .and_then(|container| container.privileges.as_ref());
    let app_armor = privileges
        .and_then(|p| p.app_armor.as_ref())
        .and_then(|a| a.mode);
    let seccomp = privileges
        .and_then(|p| p.seccomp.as_ref())
        .and_then(|s| s.mode);
    app_armor != Some(TaskSpecContainerSpecPrivilegesAppArmorModeEnum::DISABLED)
        || seccomp != Some(TaskSpecContainerSpecPrivilegesSeccompModeEnum::UNCONFINED)
}

/// Relax AppArmor and seccomp, keeping every other privilege as deployed.
pub fn relax_profile(spec: &mut ServiceSpec) -> bool {
    let Some(container) = spec
        .task_template
        .as_mut()
        .and_then(|task| task.container_spec.as_mut())
    else {
        return false;
    };
    let privileges = container
        .privileges
        .get_or_insert_with(TaskSpecContainerSpecPrivileges::default);
    privileges.app_armor = Some(TaskSpecContainerSpecPrivilegesAppArmor {
        mode: Some(TaskSpecContainerSpecPrivilegesAppArmorModeEnum::DISABLED),
    });
    privileges.seccomp = Some(TaskSpecContainerSpecPrivilegesSeccomp {
        mode: Some(TaskSpecContainerSpecPrivilegesSeccompModeEnum::UNCONFINED),
        profile: None,
    });
    true
}

/// Stack deploy creates the worker at zero replicas. Submit the first replica
/// and its profile in one versioned update so no task starts with the defaults.
fn prepare_worker(spec: &mut ServiceSpec) -> bool {
    if spec.name.as_deref() != Some("ploydok_buildkitd") || !needs_relaxed_profile(spec) {
        return false;
    }
    if !relax_profile(spec) {
        return false;
    }
    if let Some(mode) = spec.mode.as_mut().and_then(|m| m.replicated.as_mut()) {
        if mode.replicas == Some(0) {
            mode.replicas = Some(1);
        }
    }
    true
}

async fn reconcile_once(docker: &bollard::Docker) -> Result<(), bollard::errors::Error> {
    let services = docker
        .list_services(Some(ListServicesOptions {
            filters: Some(HashMap::from([(
                "label".to_string(),
                BUILDKIT_LABELS.iter().map(|l| l.to_string()).collect(),
            )])),
            ..Default::default()
        }))
        .await?;
    for summary in services {
        let Some(id) = summary.id else { continue };
        let current = docker
            .inspect_service(
                &id,
                Some(InspectServiceOptions {
                    insert_defaults: false,
                }),
            )
            .await?;
        let Some(mut spec) = current.spec else {
            continue;
        };
        if !prepare_worker(&mut spec) {
            continue;
        }
        let Some(version) = current
            .version
            .and_then(|v| v.index)
            .and_then(|v| i32::try_from(v).ok())
        else {
            warn!(service_id = %id, "Missing or out-of-range BuildKit service version");
            continue;
        };
        let name = spec.name.clone().unwrap_or_else(|| id.clone());
        docker
            .update_service(
                &id,
                spec,
                crate::service::current_spec_update(version),
                None,
            )
            .await?;
        info!(service = %name, "BuildKit security profile reapplied");
    }
    Ok(())
}

/// Reapply the profile now and after every stack deploy, as long as the agent runs.
pub fn spawn_reconcile_task(docker: bollard::Docker) {
    tokio::spawn(async move {
        let mut ticker = interval(RECONCILE_PERIOD);
        ticker.set_missed_tick_behavior(MissedTickBehavior::Delay);
        loop {
            ticker.tick().await;
            if let Err(err) = reconcile_once(&docker).await {
                warn!(error = %err, "BuildKit security profile reconcile failed");
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use bollard::models::{
        ServiceSpecMode, ServiceSpecModeReplicated, TaskSpec, TaskSpecContainerSpec,
    };

    fn spec(privileges: Option<TaskSpecContainerSpecPrivileges>) -> ServiceSpec {
        ServiceSpec {
            task_template: Some(TaskSpec {
                container_spec: Some(TaskSpecContainerSpec {
                    privileges,
                    ..Default::default()
                }),
                ..Default::default()
            }),
            ..Default::default()
        }
    }

    #[test]
    fn first_worker_gets_its_profile_and_replica_together() {
        let mut worker = spec(None);
        worker.name = Some("ploydok_buildkitd".into());
        worker.mode = Some(ServiceSpecMode {
            replicated: Some(ServiceSpecModeReplicated { replicas: Some(0) }),
            ..Default::default()
        });
        assert!(prepare_worker(&mut worker));
        assert!(!needs_relaxed_profile(&worker));
        let mode = worker.mode.as_mut().unwrap().replicated.as_mut().unwrap();
        assert_eq!(mode.replicas, Some(1));
        // A subsequent manual scale-down retains the profile and must stick.
        mode.replicas = Some(0);
        assert!(!prepare_worker(&mut worker));
        assert_eq!(worker.mode.unwrap().replicated.unwrap().replicas, Some(0));
    }

    #[test]
    fn other_services_are_untouched_even_with_matching_labels() {
        let mut other = spec(None);
        other.name = Some("other_buildkitd".into());
        assert!(!prepare_worker(&mut other));
        assert!(needs_relaxed_profile(&other));
    }

    #[test]
    fn default_profile_needs_relaxing_then_is_stable() {
        let mut deployed = spec(None);
        assert!(needs_relaxed_profile(&deployed));
        assert!(relax_profile(&mut deployed));
        assert!(!needs_relaxed_profile(&deployed));
    }

    #[test]
    fn relaxing_keeps_other_privileges() {
        let mut deployed = spec(Some(TaskSpecContainerSpecPrivileges {
            no_new_privileges: Some(true),
            ..Default::default()
        }));
        relax_profile(&mut deployed);
        let privileges = deployed
            .task_template
            .and_then(|t| t.container_spec)
            .and_then(|c| c.privileges)
            .expect("privileges");
        assert_eq!(privileges.no_new_privileges, Some(true));
    }

    #[test]
    fn half_relaxed_profile_is_completed() {
        let deployed = spec(Some(TaskSpecContainerSpecPrivileges {
            app_armor: Some(TaskSpecContainerSpecPrivilegesAppArmor {
                mode: Some(TaskSpecContainerSpecPrivilegesAppArmorModeEnum::DISABLED),
            }),
            ..Default::default()
        }));
        assert!(needs_relaxed_profile(&deployed));
    }

    #[test]
    fn spec_without_container_is_left_alone() {
        let mut deployed = ServiceSpec::default();
        assert!(!relax_profile(&mut deployed));
    }
}
