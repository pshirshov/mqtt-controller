//! Inspect scenes stored on each configured Zigbee endpoint. The Z2M
//! group inventory identifies the targets; it is never evidence that a
//! scene exists or matches. Only the versioned scene-view adapter can
//! supply that evidence.

use std::collections::{HashMap, HashSet};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use thiserror::Error;

use crate::config::{Config, Scene};

use super::client::{ExistingDevice, ExistingGroup, SCENE_ADD_EPSILON, Z2mClient, Z2mClientError};

const READ_PACE: Duration = Duration::from_millis(75);
// Hue readback can quantize the encoded XY; 16 counts per axis is less than 0.00025.
const SCENE_XY_TOLERANCE: u16 = 16;
/// Allow Z2M's remove/add sequence to settle before the physical readback.
const WRITE_SETTLE: Duration = Duration::from_millis(1500);

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SceneTargetKey {
    pub ieee_address: String,
    pub endpoint: u32,
    pub group_id: u8,
    pub scene_id: u8,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SceneStatus {
    Match,
    Mismatch,
    Missing,
    Unsupported,
    Unknown,
}

impl SceneStatus {
    pub fn is_repairable(self) -> bool {
        matches!(self, Self::Missing | Self::Mismatch)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum SceneState {
    On,
    Off,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct SceneFields {
    pub transition_ds: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state: Option<SceneState>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub brightness: Option<u8>,
    /// Raw Zigbee x/y uint16 values, not normalized decimals or mireds.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub color_xy: Option<[u16; 2]>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct SceneDesired {
    pub state: SceneState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub brightness: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub color_temp: Option<u16>,
    pub transition_ds: u16,
}

impl SceneDesired {
    fn from_scene(scene: &Scene) -> Result<Self, String> {
        let state = match scene.state.as_str() {
            "ON" => SceneState::On,
            "OFF" => SceneState::Off,
            _ => return Err("scene state is not ON or OFF".into()),
        };
        if scene.brightness == Some(255) || matches!(scene.color_temp, Some(0 | u16::MAX)) {
            return Err("scene brightness or color temperature is out of range".into());
        }
        // Match stock enhancedAdd, including the epsilon that selects it.
        let ds = ((scene.transition + SCENE_ADD_EPSILON) * 10.0).floor();
        if !ds.is_finite() || scene.transition < 0.0 || ds > u16::MAX as f64 {
            return Err("scene transition is out of range for enhancedAdd".into());
        }
        Ok(Self {
            state,
            brightness: scene.brightness,
            color_temp: scene.color_temp,
            transition_ds: ds as u16,
        })
    }

    fn complete(self, fields: SceneFields) -> bool {
        fields.state.is_some()
            && (self.brightness.is_none() || fields.brightness.is_some_and(|level| level <= 254))
            && (self.color_temp.is_none() || fields.color_xy.is_some())
    }

    fn agrees(self, a: SceneFields, b: SceneFields) -> bool {
        a.state == b.state
            && a.transition_ds == b.transition_ds
            && (self.brightness.is_none() || a.brightness == b.brightness)
            && (self.color_temp.is_none()
                || match (a.color_xy, b.color_xy) {
                    (Some(a), Some(b)) => a
                        .into_iter()
                        .zip(b)
                        .all(|(stored, desired)| stored.abs_diff(desired) <= SCENE_XY_TOLERANCE),
                    _ => false,
                })
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct SceneInspection {
    pub key: SceneTargetKey,
    /// Config's stable room/zone identifier, used by `scan`'s room filter.
    pub room: String,
    /// Physical room label, shared by multiple zones if configured that way.
    pub room_label: String,
    pub bulb: String,
    pub scene_name: String,
    pub status: SceneStatus,
    pub reason: Option<String>,
    pub desired: Option<SceneDesired>,
    pub observed: Option<SceneFields>,
    pub expected: Option<SceneFields>,
    // Capture full configuration intent (e.g. scene name and fractional
    // transition as passed to scene_add), never roundtrip it through the UI.
    #[serde(skip)]
    scene: Scene,
    #[serde(skip)]
    group_name: String,
}

impl SceneInspection {
    fn update(&mut self, status: SceneStatus, reason: impl Into<String>) {
        self.status = status;
        self.reason = Some(reason.into());
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct SceneScanIssue {
    pub room: Option<String>,
    pub bulb: Option<String>,
    pub device_id: Option<String>,
    pub reason: String,
}

#[derive(Debug, Default, Clone, Serialize)]
pub struct SceneScan {
    pub entries: Vec<SceneInspection>,
    /// Diagnostics that have no unambiguous endpoint key, or affect the
    /// whole scan (e.g. the adapter probe failed).
    pub issues: Vec<SceneScanIssue>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SceneRepairStatus {
    Verified,
    AlreadyMatching,
    Changed,
    Unavailable,
    Unconfirmed,
}

#[derive(Debug, Clone, Serialize)]
pub struct SceneRepair {
    pub key: SceneTargetKey,
    pub status: SceneRepairStatus,
    pub reason: Option<String>,
    pub inspection: Option<SceneInspection>,
}

#[derive(Debug, Error)]
pub enum ScenePlanError {
    #[error(transparent)]
    Client(#[from] Z2mClientError),
    #[error("unknown scene scan room {0:?}")]
    UnknownRoom(String),
    #[error("ambiguous scene configuration: {0}")]
    AmbiguousConfig(String),
    #[error("selection includes a duplicate or non-repairable scene target: {0:?}")]
    InvalidSelection(SceneTargetKey),
    #[error("scene readback adapter unavailable: {0}")]
    AdapterUnavailable(Z2mClientError),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "stage", rename_all = "snake_case")]
pub enum ScanProgress {
    LoadingInventory,
    CheckingAdapter,
    Reading {
        total: usize,
        completed: usize,
        current: Option<ScanEntry>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ScanEntry {
    pub room_label: String,
    pub bulb: String,
    pub endpoint: u32,
    pub scene_id: u8,
    pub scene_name: String,
}

impl From<&SceneInspection> for ScanEntry {
    fn from(entry: &SceneInspection) -> Self {
        Self {
            room_label: entry.room_label.clone(),
            bulb: entry.bulb.clone(),
            endpoint: entry.key.endpoint,
            scene_id: entry.key.scene_id,
            scene_name: entry.scene_name.clone(),
        }
    }
}

/// Scan configured endpoints without writing any Zigbee scene. `room`
/// selects an exact config `Room::name`; `None` includes all rooms.
pub async fn scan(
    client: &Z2mClient,
    config: &Config,
    room: Option<&str>,
    mut report: impl FnMut(ScanProgress),
) -> Result<SceneScan, ScenePlanError> {
    client.require_scene_connection()?;
    if let Some(name) = room
        && !config.rooms.iter().any(|room| room.name == name)
    {
        return Err(ScenePlanError::UnknownRoom(name.into()));
    }
    if !config.rooms.iter().any(|r| {
        room.is_none_or(|name| name == r.name)
            && !r.members.is_empty()
            && !r.scenes.scenes.is_empty()
    }) {
        return Ok(SceneScan::default());
    }

    report(ScanProgress::LoadingInventory);
    let (devices, groups) = tokio::try_join!(client.fetch_devices(), client.fetch_groups())?;
    let mut scan = planned_entries(config, &devices, room)?;
    for entry in &mut scan.entries {
        if let Err(reason) = check_group(&groups, entry) {
            entry.update(SceneStatus::Unknown, reason);
        }
    }
    if !scan.entries.iter().any(|entry| entry.reason.is_none()) {
        return Ok(scan);
    }
    report(ScanProgress::CheckingAdapter);
    if let Err(err) = client.probe_scene_view().await {
        scan.issues.push(SceneScanIssue {
            room: room.map(str::to_owned),
            bulb: None,
            device_id: None,
            reason: format!("scene readback adapter unavailable: {err}"),
        });
        for entry in scan
            .entries
            .iter_mut()
            .filter(|entry| entry.reason.is_none())
        {
            entry.update(SceneStatus::Unknown, "scene readback adapter unavailable");
        }
        return Ok(scan);
    }
    let total = scan.entries.len();
    let mut completed = scan
        .entries
        .iter()
        .filter(|entry| entry.reason.is_some())
        .count();
    for entry in scan
        .entries
        .iter_mut()
        .filter(|entry| entry.reason.is_none())
    {
        report(ScanProgress::Reading {
            total,
            completed,
            current: Some(ScanEntry::from(&*entry)),
        });
        inspect(client, entry).await;
        completed += 1;
        report(ScanProgress::Reading {
            total,
            completed,
            current: None,
        });
        tokio::time::sleep(READ_PACE).await;
    }
    Ok(scan)
}

/// Revalidate and attempt each explicitly selected repair. `reviewed` is
/// the server's original scan, not data supplied by the approving client.
/// A write is never retried, and a publish attempt is not verification.
pub async fn repair(
    client: &Z2mClient,
    config: &Config,
    reviewed: &SceneScan,
    selected: &[SceneTargetKey],
) -> Result<Vec<SceneRepair>, ScenePlanError> {
    client.require_scene_connection()?;
    let reviewed_by_key: HashMap<_, _> = reviewed
        .entries
        .iter()
        .map(|entry| (&entry.key, entry))
        .collect();
    let mut seen = HashSet::new();
    for key in selected {
        if !seen.insert(key)
            || !reviewed_by_key
                .get(key)
                .is_some_and(|entry| entry.status.is_repairable())
        {
            return Err(ScenePlanError::InvalidSelection(key.clone()));
        }
    }
    if selected.is_empty() {
        return Ok(Vec::new());
    }

    let devices = client.fetch_devices().await?;
    let planned = planned_entries(config, &devices, None)?;
    let by_key: HashMap<_, _> = planned
        .entries
        .into_iter()
        .map(|entry| (entry.key.clone(), entry))
        .collect();
    client
        .probe_scene_view()
        .await
        .map_err(ScenePlanError::AdapterUnavailable)?;
    let mut out = Vec::with_capacity(selected.len());
    for key in selected {
        let before = reviewed_by_key[key];
        let mut result = SceneRepair {
            key: key.clone(),
            status: SceneRepairStatus::Changed,
            reason: None,
            inspection: None,
        };
        if let Some(candidate) = by_key.get(key) {
            repair_one(client, before, candidate.clone(), &mut result).await;
        } else {
            result.reason = Some("target is no longer planned for this endpoint".into());
        }
        out.push(result);
    }
    Ok(out)
}

async fn repair_one(
    client: &Z2mClient,
    before: &SceneInspection,
    mut current: SceneInspection,
    result: &mut SceneRepair,
) {
    if before.scene != current.scene
        || before.room != current.room
        || before.bulb != current.bulb
        || before.group_name != current.group_name
    {
        result.reason = Some("configured scene or target changed since review".into());
        return;
    }
    if let Err(reason) = group_is_current(client.fetch_groups_fresh().await, &current) {
        current.update(SceneStatus::Unknown, reason);
        result.status = SceneRepairStatus::Unavailable;
        result.reason = current.reason.clone();
        result.inspection = Some(current);
        return;
    }
    inspect(client, &mut current).await;
    let unchanged = before.status == current.status
        && before.observed == current.observed
        && before.expected == current.expected;
    // Check latest inventory again in case membership changed while the
    // physical view was outstanding. This is not a distributed lock: a
    // concurrent scene/group mutation can still race a subsequent write.
    if let Err(reason) = group_is_current(client.fetch_groups().await, &current) {
        current.update(SceneStatus::Unknown, reason);
    }
    match current.status {
        SceneStatus::Match => {
            result.status = SceneRepairStatus::AlreadyMatching;
        }
        SceneStatus::Unknown | SceneStatus::Unsupported => {
            result.status = SceneRepairStatus::Unavailable;
            result.reason = current.reason.clone();
        }
        SceneStatus::Missing | SceneStatus::Mismatch if !unchanged => {
            result.reason = Some("scene readback changed since review; scan again".into());
        }
        SceneStatus::Missing | SceneStatus::Mismatch => {
            let publish = client.add_targeted_scene(&current.key, &current.scene);
            let pre_write_expected = current.expected;
            // No write retry. A later exact readback on the same connection
            // is the only success evidence, not the MQTT enqueue result.
            if let Err(err) = publish {
                current.update(
                    SceneStatus::Unknown,
                    format!("scene write not confirmed: {err}"),
                );
                result.status = SceneRepairStatus::Unconfirmed;
                result.reason = current.reason.clone();
            } else {
                tokio::time::sleep(WRITE_SETTLE).await;
                inspect(client, &mut current).await;
                if current.status == SceneStatus::Match && current.expected == pre_write_expected {
                    result.status = SceneRepairStatus::Verified;
                } else {
                    result.status = SceneRepairStatus::Unconfirmed;
                    result.reason = Some(current.reason.clone().unwrap_or_else(|| {
                        "physical readback did not confirm the intended scene".into()
                    }));
                }
            }
        }
    }
    result.inspection = Some(current);
    tokio::time::sleep(READ_PACE).await;
}

fn group_is_current(
    groups: Result<Vec<ExistingGroup>, Z2mClientError>,
    entry: &SceneInspection,
) -> Result<(), String> {
    check_group(&groups.map_err(|err| err.to_string())?, entry)
}

fn check_group(groups: &[ExistingGroup], entry: &SceneInspection) -> Result<(), String> {
    let mut matches = groups
        .iter()
        .filter(|g| g.id == entry.key.group_id || g.friendly_name == entry.group_name);
    let Some(group) = matches.next() else {
        return Err(format!(
            "group {:?} is absent from Z2M inventory",
            entry.group_name
        ));
    };
    if matches.next().is_some()
        || group.id != entry.key.group_id
        || group.friendly_name != entry.group_name
    {
        return Err(format!(
            "Z2M group name/id do not uniquely match {:?}/{}",
            entry.group_name, entry.key.group_id
        ));
    }
    if !group.members.iter().any(|m| {
        m.endpoint == entry.key.endpoint
            && m.ieee_address.eq_ignore_ascii_case(&entry.key.ieee_address)
    }) {
        return Err("configured endpoint is not a member of its Z2M group".into());
    }
    Ok(())
}

fn ieee(raw: &str) -> Option<String> {
    let hex = raw.strip_prefix("0x")?;
    (hex.len() == 16 && hex.bytes().all(|b| b.is_ascii_hexdigit()))
        .then(|| raw.to_ascii_lowercase())
}

fn resolve_member(
    config: &Config,
    devices: &[ExistingDevice],
    member: &str,
) -> Option<(String, u32)> {
    let (name, endpoint) = member.rsplit_once('/')?;
    let endpoint: u32 = endpoint.parse().ok()?;
    if !(1..=240).contains(&endpoint) {
        return None;
    }
    let address = if let Some(address) = ieee(name) {
        address
    } else {
        // Canonical config takes precedence over currently drifted names.
        // Only fall back to inventory when the config has no such alias.
        let mut canonical = config
            .name_by_address
            .iter()
            .filter(|(_, alias)| alias.as_str() == name);
        if let Some((address, _)) = canonical.next() {
            if canonical.next().is_some() {
                return None;
            }
            ieee(address)?
        } else {
            let mut matching = devices.iter().filter(|device| device.friendly_name == name);
            let device = matching.next()?;
            if matching.next().is_some() {
                return None;
            }
            let address = ieee(&device.ieee_address)?;
            if config
                .name_by_address
                .iter()
                .any(|(key, alias)| key.eq_ignore_ascii_case(&address) && alias != name)
            {
                return None;
            }
            address
        }
    };
    // Only target the actual single IEEE-addressed device in inventory.
    // An apparent device name masquerading as another IEEE is ambiguous.
    if devices
        .iter()
        .filter(|d| d.ieee_address.eq_ignore_ascii_case(&address))
        .count()
        != 1
        || devices.iter().any(|d| {
            d.friendly_name.eq_ignore_ascii_case(&address)
                && !d.ieee_address.eq_ignore_ascii_case(&address)
        })
    {
        return None;
    }
    Some((address, endpoint))
}

fn planned_entries(
    config: &Config,
    devices: &[ExistingDevice],
    room: Option<&str>,
) -> Result<SceneScan, ScenePlanError> {
    let mut keys = HashSet::new();
    let mut scan = SceneScan::default();
    for r in config
        .rooms
        .iter()
        .filter(|r| room.is_none_or(|name| name == r.name))
    {
        if r.scenes.scenes.is_empty() || r.members.is_empty() {
            continue;
        }
        if config.rooms.iter().any(|other| {
            !std::ptr::eq(r, other)
                && (other.id == r.id || other.group_name == r.group_name || other.name == r.name)
        }) {
            return Err(ScenePlanError::AmbiguousConfig(format!(
                "duplicate room/group id or name for {:?}",
                r.name
            )));
        }
        for member in &r.members {
            let Some((ieee_address, endpoint)) = resolve_member(config, devices, member) else {
                scan.issues.push(SceneScanIssue {
                    room: Some(r.name.clone()),
                    bulb: Some(member.clone()),
                    device_id: member.rsplit_once('/').and_then(|(name, _)| {
                        if config.devices.contains_key(name) {
                            Some(name.to_string())
                        } else {
                            unique_device_id_for_address(config, name).map(str::to_owned)
                        }
                    }),
                    reason: "could not uniquely identify a configured endpoint in Z2M inventory"
                        .into(),
                });
                continue;
            };
            for scene in &r.scenes.scenes {
                let key = SceneTargetKey {
                    ieee_address: ieee_address.clone(),
                    endpoint,
                    group_id: r.id,
                    scene_id: scene.id,
                };
                if !keys.insert(key.clone()) {
                    return Err(ScenePlanError::AmbiguousConfig(format!(
                        "duplicate target {key:?}"
                    )));
                }
                let (desired, reason) = match SceneDesired::from_scene(scene) {
                    Ok(desired) => (Some(desired), None),
                    Err(reason) => (None, Some(reason)),
                };
                scan.entries.push(SceneInspection {
                    key,
                    room: r.name.clone(),
                    room_label: r.room.clone(),
                    bulb: member.rsplit_once('/').expect("resolved member").0.into(),
                    scene_name: scene.name.clone(),
                    status: SceneStatus::Unknown,
                    reason,
                    desired,
                    observed: None,
                    expected: None,
                    scene: scene.clone(),
                    group_name: r.group_name.clone(),
                });
            }
        }
    }
    Ok(scan)
}

pub(super) fn unique_device_id_for_address<'a>(config: &'a Config, ieee: &str) -> Option<&'a str> {
    let mut candidates = config.devices.iter().filter(|(_, entry)| {
        !entry.is_zwave_plug() && entry.ieee_address().eq_ignore_ascii_case(ieee)
    });
    let (id, _) = candidates.next()?;
    candidates.next().is_none().then_some(id.as_str())
}

async fn inspect(client: &Z2mClient, entry: &mut SceneInspection) {
    entry.observed = None;
    entry.expected = None;
    let Some(desired) = entry.desired else { return };
    match client.view_scene(&entry.key, &desired).await {
        Ok(data) => match compare(&entry.key, desired, data) {
            Ok((status, view)) => {
                entry.status = status;
                entry.reason = view.reason.or_else(|| match status {
                    SceneStatus::Unknown => Some("scene readback unavailable on endpoint".into()),
                    SceneStatus::Unsupported => {
                        Some("endpoint does not support scene readback".into())
                    }
                    _ => None,
                });
                entry.observed = view.observed;
                entry.expected = view.expected;
            }
            Err(reason) => entry.update(SceneStatus::Unknown, reason),
        },
        Err(err) => entry.update(SceneStatus::Unknown, err.to_string()),
    }
}

#[derive(Debug, Deserialize)]
struct SceneView {
    id: String,
    endpoint: u32,
    group_id: u8,
    scene_id: u8,
    result: ViewResult,
    observed: Option<SceneFields>,
    expected: Option<SceneFields>,
    reason: Option<String>,
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
enum ViewResult {
    Found,
    Missing,
    Unsupported,
    Unavailable,
}

fn compare(
    key: &SceneTargetKey,
    desired: SceneDesired,
    data: Value,
) -> Result<(SceneStatus, SceneView), String> {
    let view: SceneView =
        serde_json::from_value(data).map_err(|err| format!("malformed scene view: {err}"))?;
    if view.id != key.ieee_address
        || view.endpoint != key.endpoint
        || view.group_id != key.group_id
        || view.scene_id != key.scene_id
    {
        return Err("scene view did not echo the requested IEEE, endpoint, group and scene".into());
    }
    let status = match view.result {
        ViewResult::Found | ViewResult::Missing => {
            let expected = view
                .expected
                .filter(|&fields| {
                    desired.complete(fields)
                        && fields.state == Some(desired.state)
                        && fields.transition_ds == desired.transition_ds
                        && (desired.brightness.is_none() || fields.brightness == desired.brightness)
                })
                .ok_or("scene view has incomplete or inconsistent expected fields")?;
            match (view.result, view.observed) {
                (ViewResult::Found, Some(observed)) if desired.complete(observed) => {
                    if desired.agrees(observed, expected) {
                        SceneStatus::Match
                    } else {
                        SceneStatus::Mismatch
                    }
                }
                (ViewResult::Missing, None) => SceneStatus::Missing,
                _ => {
                    return Err("scene view has incomplete or contradictory observed fields".into());
                }
            }
        }
        ViewResult::Unsupported | ViewResult::Unavailable => {
            if view.observed.is_some() || view.expected.is_some() {
                return Err(
                    "unavailable/unsupported scene view includes contradictory fields".into(),
                );
            }
            if matches!(view.result, ViewResult::Unsupported) {
                SceneStatus::Unsupported
            } else {
                SceneStatus::Unknown
            }
        }
    };
    Ok((status, view))
}
