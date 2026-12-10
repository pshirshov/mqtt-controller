//! Reconciliation evidence against an embedded broker and a local state-cache
//! fixture. The wire is checked independently of the DeviceReport snapshot.

mod common;

use std::time::Duration;

use common::TestBroker;
use futures_util::SinkExt;
use mqtt_controller::config::Config;
use mqtt_controller::mqtt::MqttConfig;
use mqtt_controller::provision::report::{DeviceReport, DeviceStatus::*};
use mqtt_controller::provision::{ProvisionOptions, reconcile_with_report};
use rumqttc::{AsyncClient, Event, EventLoop, MqttOptions, Packet, QoS};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio_tungstenite::{accept_async, tungstenite::Message};

const WAIT: Duration = Duration::from_secs(3);
const ZB: &str = "zigbee2mqtt/bridge/request/";
const ZW: &str = "zwave/_CLIENTS/ZWAVE_GATEWAY-zwave/api/";
const OPAQUE_OPTION: &str = "opaque-option-fixture";
const REJECTION: &str = "bridge-echo-of-a-private-value";

fn config(zwave: bool) -> Config {
    let mut config = json!({
        "name_by_address":{"0xa":"a","0xb":"b","0xc":"c"},
        "devices":{
            "a":{"kind":"light","ieee_address":"0xa","display_name":"Lamp A","room":"Office",
                 "description":"same","options":{"test_option":OPAQUE_OPTION}},
            "b":{"kind":"light","ieee_address":"0xb","description":"desired",
                 "options":{"test_option":OPAQUE_OPTION}},
            "c":{"kind":"light","ieee_address":"0xc","description":"desired"},
            "unmanaged":{"kind":"power-meter","ieee_address":"0xd"},
            "raw-member":{"kind":"light","ieee_address":"0xe"},
        },
        "rooms":[
            {"name":"one","id":1,"room":"Office","group_name":"one","members":["a/11","b/11","0xe/11"],
             "scenes":{"scenes":[],"slots":{}},"off_transition_seconds":0.8},
            {"name":"two","id":2,"room":"Office","group_name":"two","members":["b/11"],
             "scenes":{"scenes":[],"slots":{}},"off_transition_seconds":0.8},
            {"name":"three","id":3,"room":"Office","group_name":"three","members":["0xe/11"],
             "scenes":{"scenes":[],"slots":{}},"off_transition_seconds":0.8},
        ],
    });
    if zwave {
        config["devices"]["plug"] = json!({
            "kind":"plug","ieee_address":"zwave:2","variant":"fixture","capabilities":[],
            "protocol":"zwave","node_id":2,"description":"Office",
        });
    }
    serde_json::from_value(config).unwrap()
}

fn options() -> ProvisionOptions {
    ProvisionOptions {
        timeout: WAIT,
        settle: Duration::ZERO,
        fetch_attempts: 1,
        fetch_retry: Duration::ZERO,
        ..ProvisionOptions::default()
    }
}

async fn bridge(broker: &TestBroker) -> (AsyncClient, EventLoop) {
    let (client, mut receiver) = AsyncClient::new(
        MqttOptions::new("report-test-bridge", "127.0.0.1", broker.port),
        20,
    );
    client.subscribe("#", QoS::AtLeastOnce).await.unwrap();
    for (topic, body) in [
        (
            "bridge/devices",
            json!([
                {"ieee_address":"0xa","friendly_name":"a","description":"same"},
                {"ieee_address":"0xb","friendly_name":"old-b","description":"old"},
                {"ieee_address":"0x99","friendly_name":"discovered-only"},
            ]),
        ),
        (
            "bridge/groups",
            json!([
                {"id":1,"friendly_name":"one","members":[
                    {"ieee_address":"0xa","endpoint":11},{"ieee_address":"0xb","endpoint":11},
                    {"ieee_address":"0xe","endpoint":11}
                ]},
                {"id":2,"friendly_name":"two","members":[]},
                {"id":3,"friendly_name":"three","members":[]},
            ]),
        ),
    ] {
        client
            .publish(
                format!("zigbee2mqtt/{topic}"),
                QoS::AtLeastOnce,
                true,
                body.to_string(),
            )
            .await
            .unwrap();
    }
    tokio::time::timeout(WAIT, async {
        let (mut subscribed, mut published) = (false, 0);
        while !subscribed || published < 2 {
            match receiver.poll().await.unwrap() {
                Event::Incoming(Packet::SubAck(_)) => subscribed = true,
                Event::Incoming(Packet::PubAck(_)) => published += 1,
                _ => {}
            }
        }
    })
    .await
    .unwrap();
    (client, receiver)
}

async fn next_action(receiver: &mut EventLoop) -> (String, Value) {
    loop {
        if let Event::Incoming(Packet::Publish(p)) = receiver.poll().await.unwrap()
            && (p.topic.starts_with(ZB) || p.topic.ends_with("/set") || p.topic.ends_with("/get"))
        {
            return (p.topic, serde_json::from_slice(&p.payload).unwrap());
        }
    }
}

async fn expect_action(receiver: &mut EventLoop, topic: &str, body: Value) -> Option<String> {
    let (observed_topic, mut observed_body) = tokio::time::timeout(WAIT, next_action(receiver))
        .await
        .expect("reconcile did not emit the expected action");
    assert_eq!(observed_topic, topic);
    let transaction = observed_body
        .as_object_mut()
        .unwrap()
        .remove("transaction")
        .map(|value| value.as_str().unwrap().to_owned());
    assert_eq!(observed_body, body);
    transaction
}

async fn reply(client: &AsyncClient, topic: &str, body: Value) {
    client
        .publish(topic, QoS::AtLeastOnce, false, body.to_string())
        .await
        .unwrap();
}

async fn expect_rename(client: &AsyncClient, receiver: &mut EventLoop) {
    let txn = expect_action(
        receiver,
        &format!("{ZB}device/rename"),
        json!({"from":"0xb","to":"b","homeassistant_rename":true}),
    )
    .await
    .unwrap();
    reply(
        client,
        "zigbee2mqtt/bridge/response/device/rename",
        json!({"status":"ok","transaction":txn}),
    )
    .await;
}

async fn expect_description_write(receiver: &mut EventLoop) -> String {
    expect_action(
        receiver,
        &format!("{ZB}device/options"),
        json!({"id":"0xb","options":{"description":"desired"}}),
    )
    .await
    .unwrap()
}

async fn assert_no_more_actions(receiver: &mut EventLoop) {
    let unexpected = tokio::time::timeout(Duration::from_millis(100), next_action(receiver)).await;
    assert!(
        unexpected.is_err(),
        "unexpected extra action: {unexpected:?}"
    );
}

#[tokio::test]
async fn report_preserves_partial_evidence_and_unreached_checks_on_rejection() {
    let broker = TestBroker::start().await;
    let (client, mut receiver) = bridge(&broker).await;
    let config = config(false);
    let report = DeviceReport::new(&config);
    let observed = report.clone();
    let mqtt = MqttConfig::new("127.0.0.1", broker.port, "test", "", "report-rejection");
    let run = tokio::spawn(async move {
        reconcile_with_report(&config, mqtt, "ws://127.0.0.1:1", options(), &report).await
    });

    expect_rename(&client, &mut receiver).await;
    let txn = expect_description_write(&mut receiver).await;
    let live = observed.snapshot();
    assert_eq!(live[1].id, "b");
    assert_eq!(live[1].checks[0].status, Confirmed);
    assert_eq!(
        live[1].checks[1].status, NotChecked,
        "request alone is not confirmation"
    );
    reply(
        &client,
        "zigbee2mqtt/bridge/response/device/options",
        json!({
            "status":"error","transaction":txn,"error":REJECTION,
        }),
    )
    .await;
    // Keep polling the peer until the queued rejection is sent. Any new
    // write racing the failure is an unexpected action as well.
    let outcome = tokio::select! {
        result = run => result.unwrap(),
        action = next_action(&mut receiver) => panic!("unexpected action after rejection: {action:?}"),
    };
    assert!(outcome.unwrap_err().to_string().contains(REJECTION));
    assert_no_more_actions(&mut receiver).await;

    let rows = observed.snapshot();
    assert_eq!(
        rows.iter()
            .map(|r| (r.id.as_str(), r.status))
            .collect::<Vec<_>>(),
        [
            ("a", NotChecked),
            ("b", Failed),
            ("c", NotChecked),
            ("raw-member", NotChecked),
            ("unmanaged", Unmanaged),
        ]
    );
    assert_eq!(rows[0].checks[0].status, Matched);
    assert_eq!(rows[0].checks[1].status, Matched);
    assert_eq!(rows[1].checks[1].status, Failed);
    assert!(rows[1].checks[1].detail.contains("rejected"));
    assert!(
        rows[1].checks[2..]
            .iter()
            .all(|c| c.status == NotChecked && c.detail == "Check not reached")
    );
    assert!(rows[2].checks[0].detail.contains("absent"));
    let serialized = serde_json::to_string(&rows).unwrap();
    assert!(!serialized.contains(REJECTION));
    assert!(!serialized.contains(OPAQUE_OPTION));
}

#[tokio::test]
async fn report_distinguishes_bridge_confirmation_cache_match_and_unverified_set() {
    let broker = TestBroker::start().await;
    let (client, mut receiver) = bridge(&broker).await;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://{}/api", listener.local_addr().unwrap());
    let websocket = tokio::spawn(async move {
        let mut ws = accept_async(listener.accept().await.unwrap().0)
            .await
            .unwrap();
        for (topic, payload) in [
            (
                "bridge/devices",
                json!([
                    {"friendly_name":"a","type":"Router"},{"friendly_name":"b","type":"Router"},
                ]),
            ),
            ("a", json!({"test_option":OPAQUE_OPTION})),
            ("b", json!({"test_option":"different"})),
        ] {
            ws.send(Message::Text(
                json!({"topic":topic,"payload":payload}).to_string().into(),
            ))
            .await
            .unwrap();
        }
    });
    let config = config(true);
    let report = DeviceReport::new(&config);
    let observed = report.clone();
    let mqtt = MqttConfig::new("127.0.0.1", broker.port, "test", "", "report-complete");
    let run = tokio::spawn(async move {
        reconcile_with_report(&config, mqtt, &url, options(), &report).await
    });

    expect_action(
        &mut receiver,
        &format!("{ZW}getNodes/set"),
        json!({"args":[]}),
    )
    .await;
    reply(
        &client,
        &format!("{ZW}getNodes"),
        json!({
            "success":true,"result":[{"id":2,"name":"old-plug","loc":"Office"}],
        }),
    )
    .await;
    expect_action(
        &mut receiver,
        &format!("{ZW}setNodeName/set"),
        json!({"args":[2,"plug"]}),
    )
    .await;
    reply(
        &client,
        &format!("{ZW}setNodeName"),
        json!({"success":true}),
    )
    .await;
    expect_rename(&client, &mut receiver).await;
    let txn = expect_description_write(&mut receiver).await;
    reply(
        &client,
        "zigbee2mqtt/bridge/response/device/options",
        json!({"status":"ok","transaction":txn}),
    )
    .await;
    let txn = expect_action(
        &mut receiver,
        &format!("{ZB}group/members/add"),
        json!({"group":"two","device":"b","endpoint":11}),
    )
    .await
    .unwrap();
    reply(
        &client,
        "zigbee2mqtt/bridge/response/group/members/add",
        json!({"status":"ok","transaction":txn}),
    )
    .await;
    let txn = expect_action(
        &mut receiver,
        &format!("{ZB}group/members/add"),
        json!({"group":"three","device":"0xe","endpoint":11}),
    )
    .await
    .unwrap();
    reply(
        &client,
        "zigbee2mqtt/bridge/response/group/members/add",
        json!({"status":"ok","transaction":txn}),
    )
    .await;
    expect_action(
        &mut receiver,
        "zigbee2mqtt/b/set",
        json!({"test_option":OPAQUE_OPTION}),
    )
    .await;
    let summary = run.await.unwrap().unwrap();
    websocket.await.unwrap();
    assert_eq!((summary.touched, summary.skipped), (6, 7));
    assert_no_more_actions(&mut receiver).await;

    let rows = serde_json::to_value(observed.snapshot()).unwrap();
    assert_eq!(rows[0]["id"], "a");
    assert_eq!(rows[0]["display_name"], "Lamp A");
    assert_eq!(rows[0]["room"], "Office");
    assert_eq!(rows[0]["kind"], "light");
    assert_eq!(rows[0]["protocol"], "zigbee");
    assert_eq!(rows[0]["status"], "matched");
    assert!(
        rows[0]["checks"][3]["detail"]
            .as_str()
            .unwrap()
            .contains("WebSocket state cache")
    );
    assert_eq!(rows[1]["status"], "sent_unverified");
    assert_eq!(rows[1]["checks"][2]["label"], "Group one (endpoint 11)");
    assert_eq!(rows[1]["checks"][2]["status"], "matched");
    assert_eq!(rows[1]["checks"][3]["label"], "Group two (endpoint 11)");
    assert_eq!(rows[1]["checks"][3]["status"], "confirmed");
    assert_eq!(rows[1]["checks"][4]["status"], "sent_unverified");
    assert_eq!(rows[2]["display_name"], Value::Null);
    assert_eq!(rows[2]["status"], "not_checked");
    assert_eq!(rows[3]["protocol"], "zwave");
    assert_eq!(rows[3]["status"], "confirmed");
    assert_eq!(rows[3]["checks"][1]["status"], "matched");
    assert_eq!(rows[4]["id"], "raw-member");
    assert_eq!(rows[4]["status"], "confirmed");
    assert_eq!(rows[4]["checks"][0]["status"], "matched");
    assert_eq!(rows[4]["checks"][1]["status"], "confirmed");
    assert_eq!(rows[5]["kind"], "power-meter");
    assert_eq!(rows[5]["status"], "unmanaged");
    assert!(!rows.to_string().contains(OPAQUE_OPTION));
}
