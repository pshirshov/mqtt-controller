use std::collections::HashSet;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use serde::Serialize;
use tokio::sync::mpsc;
use uuid::Uuid;

use crate::config::Config;
use crate::mqtt::MqttConfig;

use super::report::{DeviceReport, DeviceResult};
use super::scene_readback::{
    self, ScanProgress, SceneInspection, SceneRepair, SceneScan, SceneStatus, SceneTargetKey,
};
use super::{ProvisionOptions, Z2mClient};

const REVIEW_LIFETIME: Duration = Duration::from_secs(10 * 60);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    Reconciling,
    Scanning,
    Repairing,
    Idle,
}

#[derive(Clone, Serialize)]
pub struct Snapshot {
    pub phase: Phase,
    pub rooms: Vec<String>,
    pub room: Option<String>,
    pub finished_at: Option<DateTime<Utc>>,
    pub scan: Option<SceneScan>,
    pub scene_history: Vec<SceneHistoryEntry>,
    pub scan_progress: Option<ScanProgress>,
    pub review: Option<Uuid>,
    pub repairs: Vec<SceneRepair>,
    pub reconciliation: Option<String>,
    pub reconciliation_finished_at: Option<DateTime<Utc>>,
    pub device_results: Vec<DeviceResult>,
    pub error: Option<String>,
}

/// Display evidence only. Only `Snapshot::scan` can authorize a repair.
#[derive(Clone, Serialize)]
pub struct SceneHistoryEntry {
    pub device_id: Option<String>,
    pub checked_at: DateTime<Utc>,
    pub inspection: SceneInspection,
}

struct State {
    snapshot: Snapshot,
    reviewed_at: Option<Instant>,
}

enum Job {
    Scan(Option<String>),
    Repair {
        compared: SceneScan,
        selected: Vec<SceneTargetKey>,
    },
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum RequestError {
    #[error("A provisioning job is already running")]
    Busy,
    #[error("Unknown lighting group")]
    UnknownRoom,
    #[error("The review was replaced, used, or expired; scan again")]
    StaleReview,
    #[error("Select one or more distinct missing or differing entries from the current scan")]
    InvalidSelection,
    #[error("Provisioning worker is unavailable")]
    Unavailable,
}

#[derive(Clone)]
pub struct ProvisioningHandle {
    state: Arc<Mutex<State>>,
    report: DeviceReport,
    jobs: mpsc::Sender<Job>,
}

impl ProvisioningHandle {
    /// The caller supervises the returned task; neither its startup sequence
    /// nor a dashboard job waits on or owns the live automation event loop.
    pub fn spawn(
        config: Arc<Config>,
        mqtt: MqttConfig,
        z2m_ws_url: String,
        options: ProvisionOptions,
    ) -> (Self, tokio::task::JoinHandle<()>) {
        let (handle, jobs) = Self::new(&config);
        let task = tokio::spawn(run(
            config,
            mqtt,
            z2m_ws_url,
            options,
            handle.state.clone(),
            handle.report.clone(),
            jobs,
        ));
        (handle, task)
    }

    fn new(config: &Config) -> (Self, mpsc::Receiver<Job>) {
        let (jobs, rx) = mpsc::channel(1);
        let mut rooms: Vec<_> = config
            .rooms
            .iter()
            .filter(|room| !room.scenes.scenes.is_empty())
            .map(|room| room.name.clone())
            .collect();
        rooms.sort();
        let state = State {
            snapshot: Snapshot {
                phase: Phase::Reconciling,
                rooms,
                room: None,
                finished_at: None,
                scan: None,
                scene_history: Vec::new(),
                scan_progress: None,
                review: None,
                repairs: Vec::new(),
                reconciliation: None,
                reconciliation_finished_at: None,
                device_results: Vec::new(),
                error: None,
            },
            reviewed_at: None,
        };
        (
            Self {
                state: Arc::new(Mutex::new(state)),
                report: DeviceReport::new(config),
                jobs,
            },
            rx,
        )
    }

    pub fn snapshot(&self) -> Snapshot {
        let state = self.state.lock().expect("provisioning state lock poisoned");
        let mut snapshot = state.snapshot.clone();
        if !review_is_fresh(&state) {
            snapshot.review = None;
        }
        if self.jobs.is_closed() {
            snapshot.phase = Phase::Idle;
            snapshot.scan_progress = None;
            snapshot.review = None;
            snapshot.error = Some(RequestError::Unavailable.to_string());
        }
        drop(state);
        snapshot.device_results = self.report.snapshot();
        snapshot
    }

    pub fn scan(&self, room: Option<String>) -> Result<(), RequestError> {
        let mut state = self.state.lock().expect("provisioning state lock poisoned");
        self.require_idle(&state)?;
        if let Some(ref room) = room
            && !state.snapshot.rooms.contains(room)
        {
            return Err(RequestError::UnknownRoom);
        }
        self.jobs
            .try_send(Job::Scan(room.clone()))
            .map_err(|_| RequestError::Unavailable)?;
        begin_scan(&mut state, room);
        Ok(())
    }

    pub fn repair(&self, review: Uuid, selected: Vec<SceneTargetKey>) -> Result<(), RequestError> {
        let mut state = self.state.lock().expect("provisioning state lock poisoned");
        self.require_idle(&state)?;
        if state.snapshot.review != Some(review) || !review_is_fresh(&state) {
            return Err(RequestError::StaleReview);
        }
        let comparison = state
            .snapshot
            .scan
            .as_ref()
            .expect("a review belongs to a completed scan");
        let eligible: HashSet<_> = comparison
            .entries
            .iter()
            .filter(|entry| matches!(entry.status, SceneStatus::Mismatch | SceneStatus::Missing))
            .map(|entry| &entry.key)
            .collect();
        let selections: HashSet<_> = selected.iter().collect();
        if selections.is_empty()
            || selections.len() != selected.len()
            || !selections.is_subset(&eligible)
        {
            return Err(RequestError::InvalidSelection);
        }
        self.jobs
            .try_send(Job::Repair {
                compared: comparison.clone(),
                selected,
            })
            .map_err(|_| RequestError::Unavailable)?;
        state.snapshot.phase = Phase::Repairing;
        state.snapshot.review = None;
        state.snapshot.error = None;
        Ok(())
    }

    fn require_idle(&self, state: &State) -> Result<(), RequestError> {
        if self.jobs.is_closed() {
            Err(RequestError::Unavailable)
        } else if state.snapshot.phase != Phase::Idle {
            Err(RequestError::Busy)
        } else {
            Ok(())
        }
    }
}

fn review_is_fresh(state: &State) -> bool {
    state
        .reviewed_at
        .is_some_and(|at| at.elapsed() < REVIEW_LIFETIME)
}

fn begin_scan(state: &mut State, room: Option<String>) {
    state.snapshot.phase = Phase::Scanning;
    state.snapshot.room = room;
    state.snapshot.finished_at = None;
    state.snapshot.scan = None;
    state.snapshot.scan_progress = Some(ScanProgress::LoadingInventory);
    state.snapshot.review = None;
    state.snapshot.repairs.clear();
    state.snapshot.error = None;
    state.reviewed_at = None;
}

fn finish_scan(state: &mut State, config: &Config, result: anyhow::Result<SceneScan>) {
    let checked_at = Utc::now();
    state.snapshot.phase = Phase::Idle;
    state.snapshot.scan_progress = None;
    state.snapshot.finished_at = Some(checked_at);
    match result {
        Ok(scan) => {
            let scope = state.snapshot.room.as_deref();
            state
                .snapshot
                .scene_history
                .retain(|entry| scope.is_some_and(|room| room != entry.inspection.room));
            state
                .snapshot
                .scene_history
                .extend(scan.entries.iter().map(|inspection| {
                    SceneHistoryEntry {
                        device_id: scene_readback::unique_device_id_for_address(
                            config,
                            &inspection.key.ieee_address,
                        )
                        .map(str::to_owned),
                        checked_at,
                        inspection: inspection.clone(),
                    }
                }));
            state.snapshot.review = Some(Uuid::new_v4());
            state.snapshot.scan = Some(scan);
            state.reviewed_at = Some(Instant::now());
        }
        Err(error) => {
            tracing::warn!(%error, "scene scan failed");
            state.snapshot.error = Some(error.to_string());
        }
    }
}

async fn run(
    config: Arc<Config>,
    mut mqtt: MqttConfig,
    z2m_ws_url: String,
    options: ProvisionOptions,
    state: Arc<Mutex<State>>,
    report: DeviceReport,
    mut jobs: mpsc::Receiver<Job>,
) {
    assert!(!options.dry_run && !options.prune && !options.force_options);
    if let Err(error) = crate::topology::Topology::build(&config) {
        tracing::error!(%error, "invalid topology; provisioning will not run");
        return;
    }
    let startup =
        super::reconcile_with_report(&config, mqtt.clone(), &z2m_ws_url, options, &report).await;
    let description = match startup {
        Ok(summary) => format!(
            "{} updated, {} already matched",
            summary.touched, summary.skipped
        ),
        Err(error) => {
            tracing::warn!(error = %format_args!("{error:#}"), "startup provisioning failed; continuing with scene scan");
            "Incomplete; see the controller journal for details".to_owned()
        }
    };
    {
        let mut state = state.lock().expect("provisioning state lock poisoned");
        state.snapshot.reconciliation = Some(description);
        state.snapshot.reconciliation_finished_at = Some(Utc::now());
        begin_scan(&mut state, None);
    }
    mqtt.client_id.push_str("-scenes");
    run_scan_job(&config, &mqtt, options.timeout, None, &state).await;

    while let Some(job) = jobs.recv().await {
        match job {
            Job::Scan(room) => {
                run_scan_job(&config, &mqtt, options.timeout, room.as_deref(), &state).await;
            }
            Job::Repair { compared, selected } => {
                let result =
                    run_repair(&config, &mqtt, options.timeout, &compared, &selected).await;
                let mut state = state.lock().expect("provisioning state lock poisoned");
                state.snapshot.phase = Phase::Idle;
                match result {
                    Ok(repairs) => {
                        let checked_at = Utc::now();
                        for repair in &repairs {
                            if let Some(inspection) = &repair.inspection
                                && let Some(entry) = state
                                    .snapshot
                                    .scene_history
                                    .iter_mut()
                                    .find(|entry| entry.inspection.key == repair.key)
                            {
                                entry.inspection = inspection.clone();
                                entry.checked_at = checked_at;
                            }
                        }
                        state.snapshot.repairs = repairs;
                    }
                    Err(error) => {
                        tracing::warn!(%error, "scene repair job failed");
                        state.snapshot.error = Some(error.to_string());
                    }
                }
            }
        }
    }
}

async fn run_scan_job(
    config: &Config,
    mqtt: &MqttConfig,
    timeout: Duration,
    room: Option<&str>,
    state: &Mutex<State>,
) {
    let result = run_scan(config, mqtt, timeout, room, |progress| {
        state
            .lock()
            .expect("provisioning state lock poisoned")
            .snapshot
            .scan_progress = Some(progress);
    })
    .await;
    finish_scan(
        &mut state.lock().expect("provisioning state lock poisoned"),
        config,
        result,
    );
}

async fn run_scan(
    config: &Config,
    mqtt: &MqttConfig,
    timeout: Duration,
    room: Option<&str>,
    report: impl FnMut(ScanProgress),
) -> anyhow::Result<SceneScan> {
    if config
        .rooms
        .iter()
        .all(|room| room.scenes.scenes.is_empty())
    {
        return Ok(SceneScan {
            entries: Vec::new(),
            issues: Vec::new(),
        });
    }
    let client = Z2mClient::connect_scene(mqtt.clone(), timeout).await?;
    let result = scene_readback::scan(&client, config, room, report).await;
    client.shutdown().await;
    Ok(result?)
}

async fn run_repair(
    config: &Config,
    mqtt: &MqttConfig,
    timeout: Duration,
    compared: &SceneScan,
    selected: &[SceneTargetKey],
) -> anyhow::Result<Vec<SceneRepair>> {
    let client = Z2mClient::connect_scene(mqtt.clone(), timeout).await?;
    let result = scene_readback::repair(&client, config, compared, selected).await;
    client.shutdown().await;
    Ok(result?)
}
