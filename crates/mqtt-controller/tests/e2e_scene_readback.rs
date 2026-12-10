//! Real MQTT broker with a dummy Z2M responder/state table; no Zigbee or
//! live broker traffic. Tests decisions and the version-1 wire contract.

mod common;

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use common::TestBroker;
use mqtt_controller::config::Config;
use mqtt_controller::mqtt::MqttConfig;
use mqtt_controller::provision::scene_readback::{
    ScanProgress, ScenePlanError, SceneRepairStatus, SceneScan, SceneStatus, repair,
    scan as scan_with_progress,
};
use mqtt_controller::provision::worker::{Phase, ProvisioningHandle, RequestError, Snapshot};
use mqtt_controller::provision::{ProvisionOptions, Z2mClient};
use rumqttc::{AsyncClient, Event, MqttOptions, Packet, QoS};
use serde_json::{Value, json};
use tokio::sync::oneshot;
use tokio::task::JoinHandle;

const A: &str = "0x0017880100000001";
const B: &str = "0x0017880100000002";
const C: &str = "0x0017880100000003";
const VIEW_REQUEST: &str = "zigbee2mqtt/bridge/request/device/scene/view";
const VIEW_RESPONSE: &str = "zigbee2mqtt/bridge/response/device/scene/view";

fn fields(level: u8) -> Value {
    json!({"transition_ds":16,"state":"ON","brightness":level,"color_xy":[27001,25421]})
}

fn config() -> Config {
    serde_json::from_value(json!({
        "name_by_address": { (A): "left" },
        "rooms": [{
            "name": "office", "room":"Office", "group_name": "z-office", "id":7,
            "members":["left/11","right/11","middle/11"],
            "scenes":{"scenes":[{"id":2,"name":"work","transition":1.65,"brightness":180,"color_temp":350}],"slots":{}},
            "off_transition_seconds":0.8,
        }],
    })).unwrap()
}

fn groups(id: u8, addresses: &[&str]) -> Value {
    json!([{
        "id":id,"friendly_name":"z-office",
        "members":addresses.iter().map(|address| json!({"ieee_address":address,"endpoint":11})).collect::<Vec<_>>(),
        // Metadata deliberately claims the scene exists on the whole group.
        "scenes":[{"id":2,"name":"work"}],
    }])
}

struct Mock {
    probe: bool,
    save_writes: bool,
    saved_write_xy: Option<[u16; 2]>,
    states: BTreeMap<String, Value>,
    view_calls: Vec<Value>,
    special_views: BTreeMap<String, Option<Value>>,
    writes: Vec<(String, Value)>,
    previous_transaction: Option<String>,
}

struct Driver {
    mock: Arc<Mutex<Mock>>,
    task: JoinHandle<()>,
}

impl Drop for Driver {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl Driver {
    async fn start(broker: &TestBroker, group_inventory: Value) -> Self {
        let mock = Arc::new(Mutex::new(Mock {
            probe: true,
            save_writes: true,
            saved_write_xy: None,
            states: BTreeMap::from([(A.into(), fields(99)), (C.into(), fields(180))]),
            view_calls: Vec::new(),
            special_views: BTreeMap::new(),
            writes: Vec::new(),
            previous_transaction: None,
        }));
        let shared_mock = mock.clone();
        let (ready, ready_rx) = oneshot::channel();
        let port = broker.port;
        let task = tokio::spawn(async move {
            let opts = MqttOptions::new("dummy-z2m-scene", "127.0.0.1", port);
            let (mqtt, mut eventloop) = AsyncClient::new(opts, 30);
            mqtt.subscribe("zigbee2mqtt/#", QoS::AtLeastOnce)
                .await
                .unwrap();
            mqtt.publish(
                "zigbee2mqtt/bridge/devices",
                QoS::AtLeastOnce,
                true,
                json!([
                    {"ieee_address":A,"friendly_name":"formerly-left"},
                    {"ieee_address":B,"friendly_name":"right"},
                    {"ieee_address":C,"friendly_name":"middle"},
                ])
                .to_string(),
            )
            .await
            .unwrap();
            mqtt.publish(
                "zigbee2mqtt/bridge/groups",
                QoS::AtLeastOnce,
                true,
                group_inventory.to_string(),
            )
            .await
            .unwrap();
            let (mut subacked, mut pubacks) = (false, 0);
            while !subacked || pubacks < 2 {
                match eventloop.poll().await.unwrap() {
                    Event::Incoming(Packet::SubAck(_)) => subacked = true,
                    Event::Incoming(Packet::PubAck(_)) => pubacks += 1,
                    _ => {}
                }
            }
            ready.send(()).unwrap();
            loop {
                let Event::Incoming(Packet::Publish(publish)) = eventloop.poll().await.unwrap()
                else {
                    continue;
                };
                if publish.topic == VIEW_REQUEST {
                    let request: Value = serde_json::from_slice(&publish.payload).unwrap();
                    let (reply, stale) = {
                        let mut mock = shared_mock.lock().unwrap();
                        mock.view_calls.push(request.clone());
                        let transaction = request["transaction"].as_str().unwrap();
                        let stale = mock.previous_transaction.replace(transaction.into());
                        let data = if request["probe"] == true {
                            if !mock.probe {
                                continue;
                            }
                            json!({"scene_view_version":1})
                        } else {
                            let mut expected = fields(180);
                            if request["desired"].get("color_temp").is_none() {
                                expected.as_object_mut().unwrap().remove("color_xy");
                            }
                            let mut result = json!({
                                "id":request["id"],"endpoint":request["endpoint"],
                                "group_id":request["group_id"],"scene_id":request["scene_id"],
                                "result":"missing","expected":expected,
                            });
                            let address = request["id"].as_str().unwrap();
                            if let Some(override_view) = mock.special_views.get(address) {
                                let Some(override_view) = override_view else {
                                    continue;
                                };
                                result.as_object_mut().unwrap().remove("expected");
                                result
                                    .as_object_mut()
                                    .unwrap()
                                    .extend(override_view.as_object().unwrap().clone());
                            } else if let Some(fields) = mock.states.get(address) {
                                result["result"] = json!("found");
                                result["observed"] = fields.clone();
                            }
                            result
                        };
                        (
                            json!({"status":"ok","data":data,"transaction":transaction}),
                            stale,
                        )
                    };
                    // A valid envelope with this request's transaction on a
                    // different route, then a late previous transaction on the
                    // right route. Neither may consume the reply waiter.
                    let wrong_route = json!({"status":"error","error":"wrong route","transaction":reply["transaction"]});
                    mqtt.publish(
                        "zigbee2mqtt/bridge/response/group/add",
                        QoS::AtLeastOnce,
                        false,
                        wrong_route.to_string(),
                    )
                    .await
                    .unwrap();
                    if let Some(stale) = stale {
                        let old =
                            json!({"status":"error","error":"late reply","transaction":stale});
                        mqtt.publish(VIEW_RESPONSE, QoS::AtLeastOnce, false, old.to_string())
                            .await
                            .unwrap();
                    }
                    mqtt.publish(VIEW_RESPONSE, QoS::AtLeastOnce, false, reply.to_string())
                        .await
                        .unwrap();
                } else if publish.topic.ends_with("/set") {
                    let body: Value = serde_json::from_slice(&publish.payload).unwrap();
                    let mut mock = shared_mock.lock().unwrap();
                    if mock.save_writes {
                        let device = publish.topic.split('/').nth(1).unwrap();
                        let mut saved = fields(180);
                        if body["scene_add"].get("color_temp").is_none() {
                            saved.as_object_mut().unwrap().remove("color_xy");
                        } else if let Some(xy) = mock.saved_write_xy {
                            saved["color_xy"] = json!(xy);
                        }
                        mock.states.insert(device.into(), saved);
                    }
                    mock.writes.push((publish.topic, body));
                }
            }
        });
        tokio::time::timeout(Duration::from_secs(3), ready_rx)
            .await
            .unwrap()
            .unwrap();
        Self { mock, task }
    }
}

async fn finished_scan(worker: &ProvisioningHandle) -> Snapshot {
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let snapshot = worker.snapshot();
            if snapshot.phase == Phase::Idle {
                assert!(
                    snapshot.review.is_some(),
                    "scan failed: {:?}",
                    snapshot.error
                );
                return snapshot;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("scan did not finish")
}

#[tokio::test]
async fn staged_scene_history_keeps_other_groups_visible_but_cannot_authorize_repairs() {
    let broker = TestBroker::start().await;
    let mut group_inventory = groups(7, &[B]);
    let mut second_group = group_inventory[0].clone();
    second_group["id"] = json!(8);
    second_group["friendly_name"] = json!("z-office-all");
    group_inventory.as_array_mut().unwrap().push(second_group);
    let driver = Driver::start(&broker, group_inventory).await;
    let mut config = serde_json::to_value(config()).unwrap();
    config["name_by_address"] = json!({(B): "right"});
    config["devices"] = json!({"right": {"kind":"light", "ieee_address":B, "room":"Office"}});
    config["rooms"][0]["members"] = json!(["right/11"]);
    config["rooms"][0]["scenes"]["slots"] =
        json!({"all":{"from":"00:00","to":"24:00","scene_ids":[2]}});
    let mut second_room = config["rooms"][0].clone();
    second_room["name"] = json!("office-all");
    second_room["group_name"] = json!("z-office-all");
    second_room["id"] = json!(8);
    config["rooms"].as_array_mut().unwrap().push(second_room);
    let config = Arc::new(serde_json::from_value(config).unwrap());
    let mqtt = MqttConfig::new("127.0.0.1", broker.port, "test", "", "history-worker");
    let options = ProvisionOptions {
        timeout: Duration::from_secs(1),
        fetch_attempts: 1,
        fetch_retry: Duration::ZERO,
        ..ProvisionOptions::default()
    };
    let (worker, task) =
        ProvisioningHandle::spawn(config, mqtt, "ws://127.0.0.1:1".into(), options);
    let all = finished_scan(&worker).await;
    assert_eq!(all.scene_history.len(), 2);
    assert_eq!(all.device_results[0].id, "right");
    assert!(all.reconciliation_finished_at.is_some());
    assert!(
        all.scene_history
            .iter()
            .all(|entry| entry.device_id.as_deref() == Some("right"))
    );
    let initial_sibling = all
        .scene_history
        .iter()
        .find(|entry| entry.inspection.key.group_id == 8)
        .unwrap();
    assert_eq!(initial_sibling.inspection.status, SceneStatus::Missing);
    let sibling_key = initial_sibling.inspection.key.clone();
    worker.scan(Some("office".into())).unwrap();
    let scoped = finished_scan(&worker).await;
    assert_ne!(all.review, scoped.review);
    assert_eq!(scoped.scan.as_ref().unwrap().entries.len(), 1);
    let sibling = scoped
        .scene_history
        .iter()
        .find(|entry| entry.inspection.key == sibling_key)
        .unwrap();
    assert_eq!(sibling.checked_at, initial_sibling.checked_at);
    assert_eq!(sibling.inspection.status, SceneStatus::Missing);
    assert_eq!(
        worker.repair(scoped.review.unwrap(), vec![sibling_key]),
        Err(RequestError::InvalidSelection)
    );
    assert!(driver.mock.lock().unwrap().writes.is_empty());
    task.abort();
}

#[tokio::test]
async fn missing_inventory_endpoint_reports_the_configured_device_without_a_repair_target() {
    let broker = TestBroker::start().await;
    let driver = Driver::start(&broker, groups(7, &[B])).await;
    let mut desired = serde_json::to_value(config()).unwrap();
    desired["devices"] = json!({"unseen": {"kind":"light", "ieee_address":"0x0017880100000004"}});
    desired["rooms"][0]["members"] = json!(["unseen/11"]);
    let desired = serde_json::from_value(desired).unwrap();
    let client = connect(&broker, Duration::from_secs(3)).await;
    let result = scan(&client, &desired, None).await.unwrap();
    assert!(result.entries.is_empty());
    assert_eq!(result.issues.len(), 1);
    assert_eq!(result.issues[0].device_id.as_deref(), Some("unseen"));
    let mock = driver.mock.lock().unwrap();
    assert!(mock.view_calls.is_empty());
    assert!(mock.writes.is_empty());
}

async fn scan(
    client: &Z2mClient,
    config: &Config,
    room: Option<&str>,
) -> Result<SceneScan, ScenePlanError> {
    scan_with_progress(client, config, room, |_| {}).await
}

#[tokio::test]
async fn scene_scan_reports_real_progress_while_a_bulb_reply_is_delayed() {
    let broker = TestBroker::start().await;
    let driver = Driver::start(&broker, groups(7, &[A, B, C])).await;
    driver
        .mock
        .lock()
        .unwrap()
        .special_views
        .insert(B.into(), None);
    let responder = common::TestClient::connect(&broker, "slow-bulb-reply").await;
    let client = connect(&broker, Duration::from_secs(3)).await;
    let (progress_tx, mut progress_rx) = tokio::sync::mpsc::unbounded_channel();
    let task = tokio::spawn(async move {
        let result = scan_with_progress(&client, &config(), None, |progress| {
            progress_tx.send(progress).unwrap();
        })
        .await;
        client.shutdown().await;
        result.unwrap()
    });
    async fn next(
        rx: &mut tokio::sync::mpsc::UnboundedReceiver<ScanProgress>,
    ) -> Result<Option<ScanProgress>, tokio::time::error::Elapsed> {
        tokio::time::timeout(Duration::from_secs(2), rx.recv()).await
    }
    assert_eq!(
        next(&mut progress_rx).await.unwrap(),
        Some(ScanProgress::LoadingInventory)
    );
    assert_eq!(
        next(&mut progress_rx).await.unwrap(),
        Some(ScanProgress::CheckingAdapter)
    );
    assert!(matches!(
        next(&mut progress_rx).await.unwrap(),
        Some(ScanProgress::Reading {
            completed: 0,
            total: 3,
            current: Some(_)
        })
    ));
    assert!(matches!(
        next(&mut progress_rx).await.unwrap(),
        Some(ScanProgress::Reading {
            completed: 1,
            total: 3,
            current: None
        })
    ));
    let Some(ScanProgress::Reading {
        completed: 1,
        total: 3,
        current: Some(entry),
    }) = next(&mut progress_rx).await.unwrap()
    else {
        panic!("expected the second scene read to be in progress");
    };
    assert_eq!(
        (entry.bulb.as_str(), entry.endpoint, entry.scene_id),
        ("right", 11, 2)
    );
    let transaction = tokio::time::timeout(Duration::from_secs(1), async {
        loop {
            if let Some(request) = driver
                .mock
                .lock()
                .unwrap()
                .view_calls
                .iter()
                .find(|request| request["id"] == B)
            {
                break request["transaction"].clone();
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
    assert!(
        progress_rx.try_recv().is_err(),
        "waiting for the bulb must not advance the count"
    );
    responder.publish(VIEW_RESPONSE, &json!({"transaction":transaction,"status":"ok","data":{
        "id":B,"endpoint":11,"scene_id":2,"group_id":7,"result":"unavailable","reason":"simulated no reply"
    }}).to_string()).await;
    assert!(matches!(
        next(&mut progress_rx).await.unwrap(),
        Some(ScanProgress::Reading {
            completed: 2,
            total: 3,
            current: None
        })
    ));
    assert!(matches!(
        next(&mut progress_rx).await.unwrap(),
        Some(ScanProgress::Reading {
            completed: 2,
            total: 3,
            current: Some(_)
        })
    ));
    assert!(matches!(
        next(&mut progress_rx).await.unwrap(),
        Some(ScanProgress::Reading {
            completed: 3,
            total: 3,
            current: None
        })
    ));
    let result = task.await.unwrap();
    assert_eq!(result.entries[1].status, SceneStatus::Unknown);
    assert!(driver.mock.lock().unwrap().writes.is_empty());
}

#[tokio::test]
async fn small_xy_round_trip_offsets_do_not_trigger_or_invalidate_repairs() {
    let broker = TestBroker::start().await;
    let driver = Driver::start(&broker, groups(7, &[A, B, C])).await;
    {
        let mut mock = driver.mock.lock().unwrap();
        let mut rounded = fields(180);
        rounded["color_xy"] = json!([27012, 25418]);
        mock.states.insert(A.into(), rounded);
        let mut outside_tolerance = fields(180);
        outside_tolerance["color_xy"] = json!([27018, 25421]);
        mock.states.insert(C.into(), outside_tolerance);
        mock.saved_write_xy = Some([27017, 25405]);
    }
    let client = connect(&broker, Duration::from_secs(3)).await;
    let config = config();
    let reviewed = scan(&client, &config, None).await.unwrap();
    assert_eq!(
        reviewed
            .entries
            .iter()
            .map(|entry| entry.status)
            .collect::<Vec<_>>(),
        [
            SceneStatus::Match,
            SceneStatus::Missing,
            SceneStatus::Mismatch
        ]
    );
    let selection = [reviewed.entries[1].key.clone()];
    let repairs = repair(&client, &config, &reviewed, &selection)
        .await
        .unwrap();
    assert_eq!(repairs[0].status, SceneRepairStatus::Verified);
    let mock = driver.mock.lock().unwrap();
    assert_eq!(mock.writes.len(), 1);
    assert_eq!(mock.writes[0].0, format!("zigbee2mqtt/{B}/11/set"));
}

async fn connect(broker: &TestBroker, timeout: Duration) -> Z2mClient {
    let mqtt = MqttConfig::new("127.0.0.1", broker.port, "test", "", "scene-readback-test");
    Z2mClient::connect_scene(mqtt, timeout).await.unwrap()
}

#[tokio::test]
async fn fixed_white_scene_matches_and_repairs_without_a_color_field() {
    let broker = TestBroker::start().await;
    let driver = Driver::start(&broker, groups(7, &[A, B, C])).await;
    driver.mock.lock().unwrap().states.insert(
        C.into(),
        json!({"transition_ds":16,"state":"ON","brightness":180}),
    );
    let mut desired = config();
    desired.rooms[0].scenes.scenes[0].color_temp = None;
    let client = connect(&broker, Duration::from_secs(2)).await;
    let reviewed = scan(&client, &desired, Some("office")).await.unwrap();
    let fixed_white = reviewed
        .entries
        .iter()
        .find(|entry| entry.key.ieee_address == C)
        .unwrap();
    assert_eq!(fixed_white.status, SceneStatus::Match);
    assert!(fixed_white.observed.unwrap().color_xy.is_none());
    let missing = reviewed
        .entries
        .iter()
        .find(|entry| entry.key.ieee_address == B)
        .unwrap();
    assert_eq!(missing.status, SceneStatus::Missing);
    let result = repair(
        &client,
        &desired,
        &reviewed,
        std::slice::from_ref(&missing.key),
    )
    .await
    .unwrap();
    assert_eq!(result[0].status, SceneRepairStatus::Verified);
    let inspection = result[0].inspection.as_ref().unwrap();
    assert_eq!(inspection.status, SceneStatus::Match);
    assert!(inspection.observed.unwrap().color_xy.is_none());
    client.shutdown().await;
    let mock = driver.mock.lock().unwrap();
    assert_eq!(
        mock.writes,
        [(
            format!("zigbee2mqtt/{B}/11/set"),
            json!({
                "scene_add":{"ID":2,"group_id":7,"name":"work","transition":1.65 + 1e-4,"state":"ON","brightness":180}
            })
        )]
    );
}

#[tokio::test]
async fn only_selected_drift_is_unicast_once_and_verified_by_new_view() {
    let broker = TestBroker::start().await;
    let driver = Driver::start(&broker, groups(7, &[A, B, C])).await;
    let config = config();
    let client = connect(&broker, Duration::from_secs(2)).await;
    let reviewed = scan(&client, &config, Some("office")).await.unwrap();
    client.shutdown().await;
    assert_eq!(
        reviewed
            .entries
            .iter()
            .map(|e| e.status)
            .collect::<Vec<_>>(),
        [
            SceneStatus::Mismatch,
            SceneStatus::Missing,
            SceneStatus::Match
        ]
    );
    assert!(reviewed.issues.is_empty());
    assert_eq!(reviewed.entries[0].observed.unwrap().brightness, Some(99));
    assert_eq!(
        reviewed.entries[0].expected.unwrap().color_xy,
        Some([27001, 25421])
    );
    assert_eq!(reviewed.entries[1].observed, None);
    assert!(driver.mock.lock().unwrap().writes.is_empty());

    let client = connect(&broker, Duration::from_secs(2)).await;
    let selected = [reviewed.entries[0].key.clone()];
    let result = repair(&client, &config, &reviewed, &selected)
        .await
        .unwrap();
    client.shutdown().await;
    assert_eq!(result[0].status, SceneRepairStatus::Verified);
    assert_eq!(
        result[0].inspection.as_ref().unwrap().status,
        SceneStatus::Match
    );

    let mock = driver.mock.lock().unwrap();
    assert_eq!(
        mock.writes,
        [(
            format!("zigbee2mqtt/{A}/11/set"),
            json!({
                "scene_add":{"ID":2,"group_id":7,"name":"work","transition":1.65 + 1e-4,
                    "state":"ON","brightness":180,"color_temp":350}
            })
        )]
    );
    assert_eq!(mock.states.get(B), None);
    let reqs = &mock.view_calls;
    assert_eq!(reqs.len(), 7); // probe + three views, probe + pre-/post-write views
    assert_eq!(reqs[0]["probe"], true);
    assert_eq!(reqs[4]["probe"], true);
    assert_ne!(reqs[0]["transaction"], reqs[4]["transaction"]);
    assert_eq!(reqs[1]["id"], A);
    assert_eq!(reqs[1]["endpoint"], 11);
    assert_eq!(reqs[1]["group_id"], 7);
    assert_eq!(reqs[1]["scene_id"], 2);
    assert_eq!(
        reqs[1]["desired"],
        json!({"state":"ON","brightness":180,"color_temp":350,"transition_ds":16})
    );
}

#[tokio::test]
async fn changed_evidence_and_already_matching_do_not_dispatch() {
    let broker = TestBroker::start().await;
    let driver = Driver::start(&broker, groups(7, &[A, B, C])).await;
    let config = config();
    let client = connect(&broker, Duration::from_secs(2)).await;
    let reviewed = scan(&client, &config, None).await.unwrap();
    {
        let mut mock = driver.mock.lock().unwrap();
        mock.states.insert(A.into(), fields(100)); // still a mismatch, but no longer the reviewed one
        mock.states.insert(B.into(), fields(180));
    }
    let keys: Vec<_> = reviewed.entries.iter().map(|e| e.key.clone()).collect();
    assert!(matches!(
        repair(&client, &config, &reviewed, &keys).await,
        Err(ScenePlanError::InvalidSelection(_))
    ));
    let result = repair(&client, &config, &reviewed, &keys[..2])
        .await
        .unwrap();
    client.shutdown().await;
    assert_eq!(
        result.iter().map(|r| r.status).collect::<Vec<_>>(),
        [
            SceneRepairStatus::Changed,
            SceneRepairStatus::AlreadyMatching
        ]
    );
    assert!(driver.mock.lock().unwrap().writes.is_empty());
}

#[tokio::test]
async fn no_physical_change_means_unconfirmed_and_no_write_retry() {
    let broker = TestBroker::start().await;
    let driver = Driver::start(&broker, groups(7, &[A, B, C])).await;
    driver.mock.lock().unwrap().save_writes = false;
    let config = config();
    let client = connect(&broker, Duration::from_secs(2)).await;
    let reviewed = scan(&client, &config, None).await.unwrap();
    let selected = [reviewed.entries[1].key.clone()];
    let result = repair(&client, &config, &reviewed, &selected)
        .await
        .unwrap();
    client.shutdown().await;
    assert_eq!(result[0].status, SceneRepairStatus::Unconfirmed);
    assert_eq!(
        result[0].inspection.as_ref().unwrap().status,
        SceneStatus::Missing
    );
    assert_eq!(driver.mock.lock().unwrap().writes.len(), 1);
}

#[tokio::test]
async fn absent_adapter_is_one_probe_failure_without_per_bulb_timeouts() {
    let broker = TestBroker::start().await;
    let driver = Driver::start(&broker, groups(7, &[A, B, C])).await;
    driver.mock.lock().unwrap().probe = false;
    let client = connect(&broker, Duration::from_millis(400)).await;
    let reviewed = scan(&client, &config(), None).await.unwrap();
    client.shutdown().await;
    assert_eq!(reviewed.issues.len(), 1);
    assert!(reviewed.issues[0].reason.contains("adapter unavailable"));
    assert_eq!(reviewed.entries.len(), 3);
    assert!(
        reviewed
            .entries
            .iter()
            .all(|e| e.status == SceneStatus::Unknown)
    );
    assert_eq!(driver.mock.lock().unwrap().view_calls.len(), 1);
}

#[tokio::test]
async fn group_metadata_does_not_authorize_wrong_id_or_nonmember_bulb() {
    let wrong = TestBroker::start().await;
    let wrong_driver = Driver::start(&wrong, groups(8, &[A, B, C])).await;
    let client = connect(&wrong, Duration::from_secs(2)).await;
    let reviewed = scan(&client, &config(), None).await.unwrap();
    client.shutdown().await;
    assert_eq!(reviewed.entries.len(), 3);
    assert!(
        reviewed
            .entries
            .iter()
            .all(|e| e.status == SceneStatus::Unknown)
    );
    assert!(wrong_driver.mock.lock().unwrap().view_calls.is_empty());

    let broker = TestBroker::start().await;
    let driver = Driver::start(&broker, groups(7, &[A, C])).await;
    let client = connect(&broker, Duration::from_secs(2)).await;
    let reviewed = scan(&client, &config(), None).await.unwrap();
    client.shutdown().await;
    assert_eq!(reviewed.entries[0].status, SceneStatus::Mismatch);
    assert_eq!(reviewed.entries[1].status, SceneStatus::Unknown);
    assert_eq!(reviewed.entries[2].status, SceneStatus::Match);
    assert!(
        driver
            .mock
            .lock()
            .unwrap()
            .view_calls
            .iter()
            .all(|call| call["id"] != B)
    );
}

#[tokio::test]
async fn incomplete_found_view_is_not_drift_even_when_some_fields_differ() {
    let broker = TestBroker::start().await;
    let driver = Driver::start(&broker, groups(7, &[A, B, C])).await;
    driver
        .mock
        .lock()
        .unwrap()
        .states
        .insert(A.into(), json!({"state":"OFF","transition_ds":5}));
    let client = connect(&broker, Duration::from_secs(2)).await;
    let reviewed = scan(&client, &config(), None).await.unwrap();
    client.shutdown().await;
    assert_eq!(reviewed.entries[0].status, SceneStatus::Unknown);
    assert_eq!(reviewed.entries[1].status, SceneStatus::Missing);
}

#[tokio::test]
async fn member_removed_after_review_is_not_inspected_or_written() {
    let broker = TestBroker::start().await;
    let driver = Driver::start(&broker, groups(7, &[A, B, C])).await;
    let config = config();
    let client = connect(&broker, Duration::from_secs(2)).await;
    let reviewed = scan(&client, &config, None).await.unwrap();
    client.shutdown().await;
    drop(driver);

    let changed = Driver::start(&broker, groups(7, &[B, C])).await;
    let client = connect(&broker, Duration::from_secs(2)).await;
    let selected = [reviewed.entries[0].key.clone()];
    let result = repair(&client, &config, &reviewed, &selected)
        .await
        .unwrap();
    client.shutdown().await;
    assert_eq!(result[0].status, SceneRepairStatus::Unavailable);
    assert!(result[0].reason.as_ref().unwrap().contains("not a member"));
    let mock = changed.mock.lock().unwrap();
    assert_eq!(mock.view_calls.len(), 1); // probe only
    assert!(mock.writes.is_empty());
}

#[tokio::test]
async fn unsupported_and_a_hung_bulb_do_not_hide_following_bulbs() {
    let broker = TestBroker::start().await;
    let driver = Driver::start(&broker, groups(7, &[A, B, C])).await;
    {
        let mut mock = driver.mock.lock().unwrap();
        mock.special_views.insert(
            A.into(),
            Some(json!({"result":"unsupported","reason":"no Scenes cluster"})),
        );
        mock.special_views.insert(B.into(), None);
    }
    let client = connect(&broker, Duration::from_millis(400)).await;
    let reviewed = scan(&client, &config(), None).await.unwrap();
    client.shutdown().await;
    assert!(reviewed.issues.is_empty());
    assert_eq!(
        reviewed
            .entries
            .iter()
            .map(|e| e.status)
            .collect::<Vec<_>>(),
        [
            SceneStatus::Unsupported,
            SceneStatus::Unknown,
            SceneStatus::Match
        ]
    );
    assert_eq!(
        reviewed.entries[0].reason.as_deref(),
        Some("no Scenes cluster")
    );
    assert!(
        reviewed.entries[1]
            .reason
            .as_deref()
            .unwrap()
            .contains("timed out")
    );
}
