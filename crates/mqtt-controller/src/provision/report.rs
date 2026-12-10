//! Per-catalog-device evidence from one non-scene reconciliation run.
//!
//! This is an observation sink, not a second reconciliation plan. Checks
//! are seeded from config so even an early exit leaves a complete roster.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use serde::Serialize;

use crate::config::{Config, catalog::PlugProtocol};
use crate::topology::DeviceKind;

use super::client::Z2mClientError;
use super::groups::{catalog_member, member_report_parts, normalize_member_key};

/// Weakest to strongest concern, for aggregating a device's checks.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DeviceStatus {
    Unmanaged,
    Matched,
    Confirmed,
    SentUnverified,
    NotChecked,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DeviceCheck {
    pub label: String,
    pub status: DeviceStatus,
    pub detail: &'static str,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DeviceResult {
    pub id: String,
    pub display_name: Option<String>,
    pub room: Option<String>,
    pub kind: &'static str,
    pub protocol: PlugProtocol,
    pub status: DeviceStatus,
    pub checks: Vec<DeviceCheck>,
}

/// Cloneable report for a single run, initialized with that run's config.
/// No guard is held across an await; snapshots may be read during the run.
#[derive(Debug, Clone)]
pub struct DeviceReport(Arc<Mutex<BTreeMap<String, DeviceEvidence>>>);

#[derive(Debug)]
struct DeviceEvidence {
    display_name: Option<String>,
    room: Option<String>,
    kind: &'static str,
    protocol: PlugProtocol,
    checks: BTreeMap<CheckKey, (DeviceStatus, &'static str)>,
}

/// Keys describe configured actions, not the status or presentation text.
#[derive(Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum CheckKey {
    ZigbeeName(String),
    ZigbeeTemporaryName(String),
    ZigbeeDescription,
    ZwaveName,
    ZwaveLocation,
    GroupMembership { group: String, endpoint: String },
    GroupRemoval { group: String, endpoint: String },
    Option(String),
}

impl CheckKey {
    pub(super) fn membership(group: &str, endpoint: &str) -> Self {
        Self::GroupMembership {
            group: group.into(),
            endpoint: endpoint.into(),
        }
    }

    fn label(&self) -> String {
        match self {
            Self::ZigbeeName(address) => format!("Zigbee name ({address})"),
            Self::ZigbeeTemporaryName(address) => format!("Temporary Zigbee rename ({address})"),
            Self::ZigbeeDescription => "Zigbee description".into(),
            Self::ZwaveName => "Z-Wave name".into(),
            Self::ZwaveLocation => "Z-Wave location".into(),
            Self::GroupMembership { group, endpoint } => {
                format!("Group {group} (endpoint {endpoint})")
            }
            Self::GroupRemoval { group, endpoint } => {
                format!("Remove from group {group} (endpoint {endpoint})")
            }
            Self::Option(key) => format!("Option: {key}"),
        }
    }
}

const NOT_REACHED: (DeviceStatus, &str) = (DeviceStatus::NotChecked, "Check not reached");

impl DeviceReport {
    pub fn new(config: &Config) -> Self {
        let mut rows: BTreeMap<_, _> = config
            .devices
            .iter()
            .map(|(id, entry)| {
                let mut checks: BTreeMap<_, _> = entry
                    .options()
                    .keys()
                    .map(|key| (CheckKey::Option(key.clone()), NOT_REACHED))
                    .collect();
                if entry.is_zwave_plug() {
                    checks.insert(CheckKey::ZwaveName, NOT_REACHED);
                    if entry.description().is_some() {
                        checks.insert(CheckKey::ZwaveLocation, NOT_REACHED);
                    }
                }
                if !entry.ieee_address().starts_with("zwave:") && entry.description().is_some() {
                    checks.insert(CheckKey::ZigbeeDescription, NOT_REACHED);
                }
                (
                    id.clone(),
                    DeviceEvidence {
                        display_name: entry.display_name().map(str::to_owned),
                        room: entry.room().map(str::to_owned),
                        kind: DeviceKind::from_entry(entry).label(),
                        protocol: entry.plug_protocol().unwrap_or_default(),
                        checks,
                    },
                )
            })
            .collect();
        for (address, id) in &config.name_by_address {
            if !address.starts_with("zwave:")
                && let Some(row) = rows.get_mut(id)
            {
                row.checks
                    .insert(CheckKey::ZigbeeName(address.clone()), NOT_REACHED);
            }
        }
        for room in &config.rooms {
            for member in &room.members {
                let member = normalize_member_key(member, &config.name_by_address);
                let (id, endpoint) = member_report_parts(&member);
                if let Some(id) = catalog_member(config, id)
                    && let Some(row) = rows.get_mut(id)
                {
                    row.checks.insert(
                        CheckKey::membership(&room.group_name, endpoint),
                        NOT_REACHED,
                    );
                }
            }
        }
        Self(Arc::new(Mutex::new(rows)))
    }

    /// Deterministic snapshot, including devices with no configured checks.
    pub fn snapshot(&self) -> Vec<DeviceResult> {
        self.0
            .lock()
            .expect("device provisioning report lock poisoned")
            .iter()
            .map(|(id, row)| DeviceResult {
                id: id.clone(),
                display_name: row.display_name.clone(),
                room: row.room.clone(),
                kind: row.kind,
                protocol: row.protocol,
                status: row
                    .checks
                    .values()
                    .map(|(status, _)| *status)
                    .max()
                    .unwrap_or(DeviceStatus::Unmanaged),
                checks: row
                    .checks
                    .iter()
                    .map(|(key, &(status, detail))| DeviceCheck {
                        label: key.label(),
                        status,
                        detail,
                    })
                    .collect(),
            })
            .collect()
    }

    pub(super) fn record(
        &self,
        id: &str,
        key: CheckKey,
        status: DeviceStatus,
        detail: &'static str,
    ) {
        let mut rows = self
            .0
            .lock()
            .expect("device provisioning report lock poisoned");
        if let Some(row) = rows.get_mut(id) {
            row.checks.insert(key, (status, detail));
        }
    }

    /// Record the bridge reply, preserving the original error for callers.
    /// Bridge-provided error text may echo configured values; don't copy it.
    pub(super) fn zigbee_reply(
        &self,
        id: &str,
        key: CheckKey,
        outcome: Result<(), Z2mClientError>,
    ) -> Result<(), Z2mClientError> {
        let (status, detail) = match &outcome {
            Ok(()) => (DeviceStatus::Confirmed, "Confirmed by Zigbee2MQTT"),
            Err(Z2mClientError::RequestRejected { .. }) => {
                (DeviceStatus::Failed, "Zigbee2MQTT request was rejected")
            }
            Err(Z2mClientError::RequestTimeout { .. }) => (
                DeviceStatus::Failed,
                "Timed out waiting for Zigbee2MQTT confirmation",
            ),
            Err(_) => (
                DeviceStatus::Failed,
                "Zigbee2MQTT request failed without confirmation",
            ),
        };
        self.record(id, key, status, detail);
        outcome
    }

    pub(super) fn zwave_reply(
        &self,
        id: &str,
        key: CheckKey,
        outcome: anyhow::Result<()>,
    ) -> anyhow::Result<()> {
        let (status, detail) = if outcome.is_ok() {
            (DeviceStatus::Confirmed, "Confirmed by Z-Wave JS UI")
        } else {
            (
                DeviceStatus::Failed,
                "Z-Wave JS UI request failed without confirmation",
            )
        };
        self.record(id, key, status, detail);
        outcome
    }
}

#[cfg(test)]
mod tests {
    use super::{CheckKey, DeviceReport, DeviceStatus::*};
    use crate::config::Config;

    #[test]
    fn report_starts_with_all_catalog_devices_and_ranks_their_checks() {
        let config = Config::from_json_str(
            r#"{
            "name_by_address":{"0xa":"bulb","0xb":"not-in-catalog"},
            "devices":{
                "bulb":{"kind":"light","ieee_address":"0xa","options":{"test_option":true}},
                "sensor":{"kind":"temperature-sensor","ieee_address":"0xc"}
            },"rooms":[]
        }"#,
        )
        .unwrap();
        let report = DeviceReport::new(&config);
        let rows = report.snapshot();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].id, "bulb");
        assert_eq!(rows[0].checks.len(), 2);
        assert!(
            rows[0]
                .checks
                .iter()
                .all(|check| check.status == NotChecked)
        );
        assert_eq!(rows[0].status, NotChecked);
        assert_eq!(rows[1].kind, "temperature-sensor");
        assert_eq!(rows[1].status, Unmanaged);

        let name_key = || CheckKey::ZigbeeName("0xa".into());
        let option_key = || CheckKey::Option("test_option".into());
        report.record("bulb", name_key(), Matched, "inventory");
        assert_eq!(report.snapshot()[0].status, NotChecked);
        report.record("bulb", option_key(), Confirmed, "confirmation");
        assert_eq!(report.snapshot()[0].status, Confirmed);
        report.record("bulb", option_key(), SentUnverified, "submission");
        report.record("bulb", name_key(), Confirmed, "confirmation");
        assert_eq!(report.snapshot()[0].status, SentUnverified);
        report.record("bulb", name_key(), NotChecked, "not reached");
        assert_eq!(report.snapshot()[0].status, NotChecked);
        report.record("bulb", option_key(), Failed, "failure");
        assert_eq!(report.snapshot()[0].status, Failed);
    }
}
