// SPDX-License-Identifier: AGPL-3.0-only
//
// Monitoring module — periodic docker stats poll + ad-hoc HTTP ping.
//
// Background task:
//   - every 2s, list containers managed by Ploydok (label ploydok.kind=*)
//   - for each, sample CPU%/mem via bollard stats (1 sample, non-streaming)
//   - cache snapshot in Arc<RwLock<HashMap<String, Snapshot>>>
//
// On ListContainers() RPC: return current cache (optionally filtered by kind),
// scanning first when the last scan failed or none ran yet.
// On PingContainer() RPC: do an HTTP GET against the container network IP + port + path.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use bollard::models::{ContainerStatsResponse, ContainerSummaryStateEnum};
use bollard::query_parameters::{ListContainersOptions, StatsOptions};
use futures::StreamExt;
use tokio::sync::RwLock;

use ploydok_proto::agent::{
    ContainerHealthStatus, ContainerSnapshot, InspectContainerHealthResponse,
    ListContainersRequest, ListContainersResponse, PingContainerRequest, PingContainerResponse,
};

/// Ports the API already treats as local infrastructure. Repeated here so a
/// compromised API cannot turn PingContainer into an SSRF against them.
pub const RESERVED_PING_PORTS: &[u32] = &[22, 5000, 2020, 8180, 8181, 8543];

/// Validate PingContainer path and port before any network request.
pub fn validate_ping_request(port: u32, path: &str) -> Result<(), String> {
    if path.is_empty() {
        return Err("path is mandatory".to_string());
    }
    if path.len() > 256 {
        return Err("path exceeds 256 characters".to_string());
    }
    if !path.starts_with('/') {
        return Err("path must start with '/'".to_string());
    }
    if path.contains('@') {
        return Err("path must not contain '@'".to_string());
    }
    if path
        .bytes()
        .any(|b| b.is_ascii_whitespace() || b < 0x20 || b == 0x7f)
    {
        return Err("path must not contain whitespace or control characters".to_string());
    }
    if port == 0 || port > 65535 {
        return Err("port out of range".to_string());
    }
    if RESERVED_PING_PORTS.contains(&port) {
        return Err("port is reserved for internal infrastructure".to_string());
    }
    Ok(())
}

// ─────────────────────────────────────────────────────────────────────────────
// Internal snapshot (richer than proto — carries ping state)
// ─────────────────────────────────────────────────────────────────────────────

#[derive(Clone, Debug)]
pub struct Snapshot {
    pub id: String,
    pub name: String,
    pub image: String,
    pub status: String,
    pub uptime_s: u64,
    pub cpu_pct: f64,
    pub mem_bytes: u64,
    pub mem_limit_bytes: u64,
    pub restart_count: u32,
    pub kind: String,
    pub app_id: String,
    pub service_id: String,
    pub color: String,
    /// (latency_ms, ok) from the last PingContainer call; None if never pinged.
    pub last_pong: Option<(u64, bool)>,
    pub last_seen_ms: u64,
}

// ─────────────────────────────────────────────────────────────────────────────
// Monitor
// ─────────────────────────────────────────────────────────────────────────────

pub struct Monitor {
    cache: Arc<RwLock<HashMap<String, Snapshot>>>,
    /// False until a scan succeeds, and again once one fails: the cache then
    /// proves nothing.
    scanned: AtomicBool,
    docker: Arc<bollard::Docker>,
}

impl Monitor {
    pub fn new(docker: bollard::Docker) -> Arc<Self> {
        Arc::new(Self {
            cache: Arc::new(RwLock::new(HashMap::new())),
            scanned: AtomicBool::new(false),
            docker: Arc::new(docker),
        })
    }

    /// Spawn the background polling task (2-second interval).
    /// Must be called once after construction, before serving RPCs.
    pub fn spawn_poll_task(self: Arc<Self>) {
        tokio::spawn(async move {
            loop {
                if let Err(e) = self.poll_once().await {
                    self.scanned.store(false, Ordering::Release);
                    tracing::warn!(error = %e, "poll_once: list_containers failed");
                }
                tokio::time::sleep(Duration::from_secs(2)).await;
            }
        });
    }

    /// Single poll iteration — collect all ploydok-labelled containers + sample stats.
    async fn poll_once(&self) -> Result<(), bollard::errors::Error> {
        // List containers with label "ploydok.kind" (any value).
        let options = ListContainersOptions {
            all: true,
            filters: Some(HashMap::from([(
                "label".into(),
                vec!["ploydok.kind".into()],
            )])),
            ..Default::default()
        };

        let containers = self.docker.list_containers(Some(options)).await?;

        let now_ms = unix_now_ms();

        // Collecte en parallèle : chaque container fait inspect + stats en
        // concurrence. Sans ça, 3 containers × ~2s (stream 2 frames) = 6s
        // sérialisé > interval 2s → les snapshots restent à 0 plusieurs cycles.
        let futures = containers
            .into_iter()
            .map(|c| self.build_snapshot(c, now_ms));
        let snapshots: Vec<Snapshot> = futures::future::join_all(futures)
            .await
            .into_iter()
            .flatten()
            .collect();

        let mut cache = self.cache.write().await;
        // Replace (not merge) so containers that have been `docker rm`'d
        // disappear from the snapshot — sinon ils restent "tracked" à vie.
        apply_snapshots(&mut cache, snapshots);
        self.scanned.store(true, Ordering::Release);
        Ok(())
    }

    async fn build_snapshot(
        &self,
        c: bollard::models::ContainerSummary,
        now_ms: u64,
    ) -> Option<Snapshot> {
        {
            let id = match &c.id {
                Some(id) => id.clone(),
                None => return None,
            };

            let name = c
                .names
                .as_ref()
                .and_then(|v| v.first())
                .cloned()
                .unwrap_or_default()
                .trim_start_matches('/')
                .to_string();

            let image = c.image.clone().unwrap_or_default();

            let labels = c.labels.clone().unwrap_or_default();
            let kind = labels.get("ploydok.kind").cloned().unwrap_or_default();
            let app_id = labels.get("ploydok.app_id").cloned().unwrap_or_default();
            let service_id = labels
                .get("ploydok.service_id")
                .cloned()
                .unwrap_or_default();
            let color = labels.get("ploydok.color").cloned().unwrap_or_default();

            let status = map_status(c.state, c.status.as_deref().unwrap_or(""));

            // Inspect pour récupérer restart_count + started_at (list_containers
            // ne les expose pas). Best-effort — on log et continue si ça rate.
            let (restart_count, uptime_s) = match self.docker.inspect_container(&id, None).await {
                Ok(info) => {
                    let rc = info
                        .restart_count
                        .and_then(|v| u32::try_from(v).ok())
                        .unwrap_or(0);
                    let up = info
                        .state
                        .as_ref()
                        .and_then(|s| s.started_at.as_deref())
                        .and_then(parse_iso8601_to_unix_secs)
                        .map(|started| {
                            let now_s = SystemTime::now()
                                .duration_since(UNIX_EPOCH)
                                .unwrap_or_default()
                                .as_secs();
                            now_s.saturating_sub(started)
                        })
                        .unwrap_or(0);
                    let up = if status == "running" || status == "unhealthy" {
                        up
                    } else {
                        0
                    };
                    (rc, up)
                }
                Err(e) => {
                    tracing::debug!(container_id = %id, error = %e, "inspect failed");
                    (0, 0)
                }
            };

            // Sample stats (2 frames espacées pour avoir un cpu_delta non-nul).
            let (cpu_pct, mem_bytes, mem_limit_bytes) = sample_stats(&self.docker, &id).await;

            // Preserve existing ping result if present.
            let last_pong = {
                let guard = self.cache.read().await;
                guard.get(&id).and_then(|s| s.last_pong)
            };

            Some(Snapshot {
                id,
                name,
                image,
                status,
                uptime_s,
                cpu_pct,
                mem_bytes,
                mem_limit_bytes,
                restart_count,
                kind,
                app_id,
                service_id,
                color,
                last_pong,
                last_seen_ms: now_ms,
            })
        }
    }

    /// Return a list of proto `ContainerSnapshot`, optionally filtered by kind.
    /// Deletion erases files once this list is empty, so it never answers from a
    /// cache that Docker did not confirm.
    pub async fn list(
        &self,
        req: &ListContainersRequest,
    ) -> Result<ListContainersResponse, bollard::errors::Error> {
        if !self.scanned.load(Ordering::Acquire) {
            self.poll_once().await?;
        }
        let guard = self.cache.read().await;
        let kind_filter = req.kind_filter.as_str();

        let containers: Vec<ContainerSnapshot> = guard
            .values()
            .filter(|s| kind_filter.is_empty() || s.kind == kind_filter)
            .map(snapshot_to_proto)
            .collect();

        Ok(ListContainersResponse { containers })
    }

    /// Saga recovery needs an authoritative Docker listing, including stopped
    /// containers. Monitoring cache absence is not proof of resource absence.
    pub async fn list_services(&self) -> Result<ListContainersResponse, bollard::errors::Error> {
        let summaries = self
            .docker
            .list_containers(Some(ListContainersOptions {
                all: true,
                filters: Some(HashMap::from([(
                    "label".to_string(),
                    vec!["ploydok.kind=service".to_string()],
                )])),
                ..Default::default()
            }))
            .await?;
        let snapshots = futures::future::join_all(
            summaries
                .into_iter()
                .map(|c| self.build_snapshot(c, unix_now_ms())),
        )
        .await;
        Ok(ListContainersResponse {
            containers: snapshots
                .into_iter()
                .flatten()
                .map(|s| snapshot_to_proto(&s))
                .collect(),
        })
    }

    /// Perform an HTTP GET ping against the container's first network IP.
    pub async fn ping(&self, req: PingContainerRequest) -> PingContainerResponse {
        if let Err(error) = validate_ping_request(req.port, &req.path) {
            return PingContainerResponse {
                ok: false,
                status_code: 0,
                latency_ms: 0,
                error,
            };
        }

        // Resolve container IP via inspect.
        let ip = match self.resolve_container_ip(&req.container_id).await {
            Ok(ip) => ip,
            Err(e) => {
                return PingContainerResponse {
                    ok: false,
                    status_code: 0,
                    latency_ms: 0,
                    error: format!("inspect error: {e}"),
                };
            }
        };

        let timeout_ms = req.timeout_ms.min(5000) as u64;
        let url = format!("http://{}:{}{}", ip, req.port, req.path);

        let client = match reqwest::Client::builder()
            .timeout(Duration::from_millis(timeout_ms.max(100)))
            .redirect(reqwest::redirect::Policy::none())
            .build()
        {
            Ok(c) => c,
            Err(e) => {
                return PingContainerResponse {
                    ok: false,
                    status_code: 0,
                    latency_ms: 0,
                    error: format!("http client build error: {e}"),
                };
            }
        };

        let start = std::time::Instant::now();
        let result = client.get(&url).send().await;
        let latency_ms = start.elapsed().as_millis() as u64;

        let resp = match result {
            Ok(r) => {
                let status_code = r.status().as_u16() as u32;
                let ok = r.status().is_success();
                PingContainerResponse {
                    ok,
                    status_code,
                    latency_ms,
                    error: String::new(),
                }
            }
            Err(e) => PingContainerResponse {
                ok: false,
                status_code: 0,
                latency_ms,
                error: e.to_string(),
            },
        };

        // Update cached ping result.
        let mut guard = self.cache.write().await;
        if let Some(snap) = guard.get_mut(&req.container_id) {
            snap.last_pong = Some((latency_ms, resp.ok));
        }

        resp
    }

    /// Inspect a container's Docker-maintained health state.
    ///
    /// The Docker daemon runs the `HEALTHCHECK` declared on the container (the
    /// API runner injects one at create time on every app container) and
    /// exposes the rolling state via `inspect_container().State.Health`. This
    /// is the source of truth: probing happens *inside* the container, so the
    /// agent does not need to be on the same Docker network as the target.
    ///
    /// Errors are folded into the response rather than propagated, so the API
    /// poll loop can keep going without unwrapping a Status:
    /// - Docker 404 → `container_missing = true`, status = NONE.
    /// - Other Docker errors → status = NONE, error message in
    ///   `last_probe_output` (truncated to 4 KiB).
    /// - Container without a HEALTHCHECK declared → status = NONE.
    pub async fn inspect_health(&self, container_id: &str) -> InspectContainerHealthResponse {
        let info = match self.docker.inspect_container(container_id, None).await {
            Ok(info) => info,
            Err(bollard::errors::Error::DockerResponseServerError {
                status_code: 404, ..
            }) => {
                return InspectContainerHealthResponse {
                    status: ContainerHealthStatus::None as i32,
                    failing_streak: 0,
                    last_probe_output: String::new(),
                    container_missing: true,
                    running: Some(false),
                    exit_code: Some(-1),
                    state: Some(String::new()),
                };
            }
            Err(e) => {
                let msg: String = format!("inspect error: {e}").chars().take(4096).collect();
                return InspectContainerHealthResponse {
                    status: ContainerHealthStatus::None as i32,
                    failing_streak: 0,
                    last_probe_output: msg,
                    container_missing: false,
                    running: Some(false),
                    exit_code: Some(-1),
                    state: Some(String::new()),
                };
            }
        };

        let health = info.state.as_ref().and_then(|s| s.health.as_ref());
        let (status, failing_streak, last_output) = match health {
            None => (ContainerHealthStatus::None, 0u32, String::new()),
            Some(h) => {
                let status = match h.status {
                    Some(bollard::models::HealthStatusEnum::STARTING) => {
                        ContainerHealthStatus::Starting
                    }
                    Some(bollard::models::HealthStatusEnum::HEALTHY) => {
                        ContainerHealthStatus::Healthy
                    }
                    Some(bollard::models::HealthStatusEnum::UNHEALTHY) => {
                        ContainerHealthStatus::Unhealthy
                    }
                    _ => ContainerHealthStatus::None,
                };
                let last_output = h
                    .log
                    .as_ref()
                    .and_then(|logs| logs.last())
                    .and_then(|entry| entry.output.clone())
                    .unwrap_or_default();
                let last_output: String = last_output.chars().take(4096).collect();
                let failing_streak = h.failing_streak.unwrap_or(0).max(0) as u32;
                (status, failing_streak, last_output)
            }
        };

        InspectContainerHealthResponse {
            status: status as i32,
            failing_streak,
            last_probe_output: last_output,
            container_missing: false,
            running: Some(
                info.state.as_ref().and_then(|state| state.status.as_ref())
                    == Some(&bollard::models::ContainerStateStatusEnum::RUNNING),
            ),
            exit_code: Some(
                info.state
                    .as_ref()
                    .and_then(|state| state.exit_code)
                    .map(|code| code as i32)
                    .unwrap_or(-1),
            ),
            state: Some(
                info.state
                    .as_ref()
                    .and_then(|state| state.status.as_ref())
                    .map(ToString::to_string)
                    .unwrap_or_default(),
            ),
        }
    }

    /// Resolve the first available network IP for a container via Docker inspect.
    async fn resolve_container_ip(&self, container_id: &str) -> anyhow::Result<String> {
        let info = self.docker.inspect_container(container_id, None).await?;

        let ip = info
            .network_settings
            .as_ref()
            .and_then(|ns| ns.networks.as_ref())
            .and_then(|nets| nets.values().next())
            .and_then(|ep| ep.ip_address.clone())
            .filter(|ip| !ip.is_empty())
            .ok_or_else(|| anyhow::anyhow!("no network IP found for container {}", container_id))?;

        Ok(ip)
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// Private helpers
// ─────────────────────────────────────────────────────────────────────────────

/// Sample 2 stats frames espacées et calcule CPU% à partir de la 2e (qui aura
/// des `precpu_stats` non-nuls, nécessaires pour la formule cpu_delta).
/// `one_shot=true` renvoie une seule frame avec precpu=0 → cpu_pct=0, inutile.
/// Returns (0.0, 0, 0) on any error — poll loop must not crash.
async fn sample_stats(docker: &bollard::Docker, id: &str) -> (f64, u64, u64) {
    let options = StatsOptions {
        stream: true,
        one_shot: false,
    };

    let mut stream = docker.stats(id, Some(options));

    // Skip la première frame (sert de baseline precpu_stats).
    let _first = stream.next().await;

    // La seconde frame contient un cpu_delta exploitable.
    match stream.next().await {
        Some(Ok(stats)) => {
            let cpu_pct = cpu_usage_cores(&stats) * 100.0;
            let (mem_bytes, mem_limit_bytes) = memory_usage(&stats);
            (cpu_pct, mem_bytes, mem_limit_bytes)
        }
        Some(Err(e)) => {
            tracing::debug!(container_id = %id, error = %e, "sample_stats: stats error");
            (0.0, 0, 0)
        }
        None => (0.0, 0, 0),
    }
}

/// Parse un timestamp ISO 8601 (ex. "2026-04-17T09:31:05.123456789Z") vers
/// Unix secondes. Retourne None si invalide ou zero time ("0001-01-01T…").
fn parse_iso8601_to_unix_secs(s: &str) -> Option<u64> {
    if s.starts_with("0001-") || s.is_empty() {
        return None;
    }
    // Parse le format RFC3339 à la main (sans dépendre de chrono).
    // Format attendu: YYYY-MM-DDTHH:MM:SS[.fraction]Z
    let date_end = s.find('T')?;
    let (date, rest) = s.split_at(date_end);
    let rest = &rest[1..];
    let time_end = rest.find(['.', 'Z', '+', '-'])?;
    let time = &rest[..time_end];

    let mut dparts = date.split('-');
    let year: i32 = dparts.next()?.parse().ok()?;
    let month: u32 = dparts.next()?.parse().ok()?;
    let day: u32 = dparts.next()?.parse().ok()?;

    let mut tparts = time.split(':');
    let hour: u32 = tparts.next()?.parse().ok()?;
    let min: u32 = tparts.next()?.parse().ok()?;
    let sec: u32 = tparts.next()?.parse().ok()?;

    // Algorithme Howard Hinnant — days_from_civil.
    // https://howardhinnant.github.io/date_algorithms.html#days_from_civil
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y / 400 } else { (y - 399) / 400 };
    let yoe = (y - era * 400) as u32;
    let doy = (153 * (if month > 2 { month - 3 } else { month + 9 }) + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days_since_epoch: i64 = era as i64 * 146_097 + doe as i64 - 719_468;

    let secs = days_since_epoch * 86_400 + hour as i64 * 3_600 + min as i64 * 60 + sec as i64;

    if secs < 0 {
        None
    } else {
        Some(secs as u64)
    }
}

/// CPU consumption in cores. Docker needs two complete samples for a usable delta.
pub(crate) fn cpu_usage_cores(stats: &ContainerStatsResponse) -> f64 {
    let (Some(current), Some(previous)) = (&stats.cpu_stats, &stats.precpu_stats) else {
        return 0.0;
    };
    let (Some(usage), Some(previous_usage)) = (&current.cpu_usage, &previous.cpu_usage) else {
        return 0.0;
    };
    let (Some(total), Some(prev_total), Some(system), Some(prev_system)) = (
        usage.total_usage,
        previous_usage.total_usage,
        current.system_cpu_usage,
        previous.system_cpu_usage,
    ) else {
        return 0.0;
    };
    let system_delta = system.saturating_sub(prev_system);
    if system_delta == 0 {
        return 0.0;
    }
    let cpus = current
        .online_cpus
        .map(f64::from)
        .unwrap_or_else(|| usage.percpu_usage.as_ref().map_or(1.0, |v| v.len() as f64));
    (total.saturating_sub(prev_total) as f64 / system_delta as f64) * cpus
}

pub(crate) fn memory_usage(stats: &ContainerStatsResponse) -> (u64, u64) {
    let Some(memory) = &stats.memory_stats else {
        return (0, 0);
    };
    // Rootless cgroup v2 may provide only the individual memory counters.
    let usage = memory.usage.unwrap_or_else(|| {
        memory.stats.as_ref().map_or(0, |counters| {
            let anon = counters.get("anon").copied().unwrap_or(0);
            anon.saturating_add(counters.get("file").copied().unwrap_or(0))
        })
    });
    (usage, memory.limit.unwrap_or(0))
}

/// Map bollard container state/status strings to our canonical status string.
///
/// Docker `State.Status` values: "created", "restarting", "running", "removing",
/// "paused", "exited", "dead".
/// Docker `State.Health.Status`: "healthy", "unhealthy", "starting", "none".
fn map_status(state: Option<ContainerSummaryStateEnum>, status: &str) -> String {
    use ContainerSummaryStateEnum::*;
    match state {
        Some(RUNNING) => {
            if status.contains("health: starting") || status.contains("(starting)") {
                "starting".to_string()
            } else if status.contains("unhealthy") {
                "unhealthy".to_string()
            } else {
                "running".to_string()
            }
        }
        Some(CREATED | RESTARTING) => "starting".to_string(),
        Some(EXITED | DEAD | PAUSED | REMOVING) => "stopped".to_string(),
        Some(EMPTY) | None => {
            // Fallback: inspect the status string (e.g. "Up 2 hours (healthy)")
            if status.starts_with("Up") {
                if status.contains("unhealthy") {
                    "unhealthy".to_string()
                } else {
                    "running".to_string()
                }
            } else if status.starts_with("Exited") || status.starts_with("Dead") {
                "stopped".to_string()
            } else {
                "unknown".to_string()
            }
        }
    }
}

/// Convert an internal `Snapshot` to a proto `ContainerSnapshot`.
fn snapshot_to_proto(s: &Snapshot) -> ContainerSnapshot {
    let (last_ping_ms, last_ping_ok) = s.last_pong.unwrap_or((0, false));
    ContainerSnapshot {
        id: s.id.clone(),
        name: s.name.clone(),
        image: s.image.clone(),
        status: s.status.clone(),
        uptime_s: s.uptime_s,
        cpu_pct: s.cpu_pct,
        mem_bytes: s.mem_bytes,
        mem_limit_bytes: s.mem_limit_bytes,
        restart_count: s.restart_count,
        kind: s.kind.clone(),
        app_id: s.app_id.clone(),
        service_id: s.service_id.clone(),
        color: s.color.clone(),
        last_ping_ms,
        last_ping_ok,
        last_seen_ms: s.last_seen_ms,
    }
}

/// Current Unix time in milliseconds.
fn unix_now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

/// Replace the cache contents with the given snapshots, keyed by container id.
/// Clearing first ensures that containers which disappeared from the Docker
/// listing (e.g. `docker rm`'d after a blue-green swap) are evicted instead of
/// lingering in the monitoring overview forever.
pub(crate) fn apply_snapshots(cache: &mut HashMap<String, Snapshot>, snapshots: Vec<Snapshot>) {
    cache.clear();
    for snap in snapshots {
        cache.insert(snap.id.clone(), snap);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cpu_usage_uses_online_or_per_cpu_counts_and_requires_a_baseline() {
        let mut stats: ContainerStatsResponse = serde_json::from_value(serde_json::json!({
            "cpu_stats": {
                "cpu_usage": { "total_usage": 60, "percpu_usage": [40, 20] },
                "system_cpu_usage": 180, "online_cpus": 4
            },
            "precpu_stats": { "cpu_usage": { "total_usage": 20 }, "system_cpu_usage": 100 }
        }))
        .unwrap();
        assert_eq!(cpu_usage_cores(&stats), 2.0);
        stats.cpu_stats.as_mut().unwrap().online_cpus = None;
        assert_eq!(cpu_usage_cores(&stats), 1.0);
        stats.precpu_stats.as_mut().unwrap().system_cpu_usage = Some(180);
        assert_eq!(cpu_usage_cores(&stats), 0.0);
        stats.precpu_stats.as_mut().unwrap().system_cpu_usage = None;
        assert_eq!(cpu_usage_cores(&stats), 0.0);
        stats.precpu_stats = None;
        assert_eq!(cpu_usage_cores(&stats), 0.0);
    }

    #[test]
    fn memory_usage_prefers_reported_usage_and_falls_back_to_cgroup_counters() {
        let mut stats: ContainerStatsResponse = serde_json::from_value(serde_json::json!({
            "memory_stats": {
                "usage": 0, "limit": 256, "stats": { "anon": 64, "file": 32, "kernel": 8 }
            }
        }))
        .unwrap();
        assert_eq!(memory_usage(&stats), (0, 256));
        stats.memory_stats.as_mut().unwrap().usage = None;
        assert_eq!(memory_usage(&stats), (96, 256));
        stats.memory_stats = None;
        assert_eq!(memory_usage(&stats), (0, 0));
    }

    fn snap(id: &str) -> Snapshot {
        Snapshot {
            id: id.to_string(),
            name: format!("ploydok-app-{id}"),
            image: "registry.local/app:sha".to_string(),
            status: "running".to_string(),
            uptime_s: 1,
            cpu_pct: 0.0,
            mem_bytes: 0,
            mem_limit_bytes: 0,
            restart_count: 0,
            kind: "app".to_string(),
            app_id: "app-1".to_string(),
            service_id: String::new(),
            color: "blue".to_string(),
            last_pong: None,
            last_seen_ms: 0,
        }
    }

    #[test]
    fn marketplace_owner_survives_snapshot_wire_encoding() {
        use prost::Message;
        let mut service = snap("service-container");
        service.kind = "service".to_string();
        service.app_id.clear();
        service.service_id = "service-owner".to_string();
        let wire = snapshot_to_proto(&service).encode_to_vec();
        let decoded = ContainerSnapshot::decode(wire.as_slice()).expect("valid snapshot");
        assert_eq!(decoded.service_id, "service-owner");
        assert!(decoded.app_id.is_empty());
    }

    #[test]
    fn apply_snapshots_evicts_removed_containers() {
        let mut cache: HashMap<String, Snapshot> = HashMap::new();
        apply_snapshots(&mut cache, vec![snap("blue"), snap("green")]);
        assert_eq!(cache.len(), 2);

        // Next poll sees only "green" — "blue" was docker-rm'd after a
        // blue-green swap. It must disappear from the cache.
        apply_snapshots(&mut cache, vec![snap("green")]);
        assert_eq!(cache.len(), 1);
        assert!(cache.contains_key("green"));
        assert!(!cache.contains_key("blue"));
    }

    #[test]
    fn apply_snapshots_empty_listing_clears_cache() {
        let mut cache: HashMap<String, Snapshot> = HashMap::new();
        apply_snapshots(&mut cache, vec![snap("blue")]);
        assert_eq!(cache.len(), 1);

        apply_snapshots(&mut cache, vec![]);
        assert!(cache.is_empty());
    }

    #[test]
    fn map_status_tracks_healthcheck_starting_and_unhealthy() {
        let running = Some(ContainerSummaryStateEnum::RUNNING);
        assert_eq!(
            map_status(running, "Up 3 seconds (health: starting)"),
            "starting"
        );
        assert_eq!(map_status(running, "Up 2 minutes (unhealthy)"), "unhealthy");
        assert_eq!(map_status(running, "Up 1 minute (healthy)"), "running");
        assert_eq!(map_status(None, "Exited (0) 3 seconds ago"), "stopped");
    }

    #[test]
    fn ping_requires_absolute_path_without_at_or_whitespace() {
        assert!(validate_ping_request(8080, "/health").is_ok());
        assert!(validate_ping_request(8080, "health").is_err());
        assert!(validate_ping_request(8080, "/foo@bar").is_err());
        assert!(validate_ping_request(8080, "/foo bar").is_err());
        assert!(validate_ping_request(8080, "").is_err());
    }

    #[test]
    fn ping_blocks_reserved_infrastructure_ports() {
        for port in RESERVED_PING_PORTS {
            assert!(
                validate_ping_request(*port, "/").is_err(),
                "reserved port {port} must be refused"
            );
        }
        assert!(validate_ping_request(8080, "/").is_ok());
    }
}
