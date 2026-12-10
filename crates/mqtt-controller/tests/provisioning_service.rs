mod common;

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use mqtt_controller::mqtt::MqttConfig;
use mqtt_controller::provision::{
    ProvisionOptions,
    worker::{Phase, ProvisioningHandle, RequestError},
};
use mqtt_controller::time::FakeClock;
use mqtt_controller::web::{
    bind_and_start_web_server, history::HeatingHistory, provisioning::ProvisioningWeb,
};
use serde_json::Value;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::{broadcast, mpsc};

const FIXTURE_KEY: &str = "fixture-admin-key-for-provisioning-only";

async fn http(
    address: SocketAddr,
    method: &str,
    path: &str,
    key: Option<&str>,
    body: &str,
) -> (u16, Value) {
    http_with_origin(address, method, path, key, body, None).await
}

async fn http_with_origin(
    address: SocketAddr,
    method: &str,
    path: &str,
    key: Option<&str>,
    body: &str,
    origin: Option<&str>,
) -> (u16, Value) {
    let mut socket = tokio::net::TcpStream::connect(address).await.unwrap();
    let origin = origin.map_or_else(String::new, |value| format!("Origin: {value}\r\n"));
    let authorization = key.map_or_else(String::new, |key| {
        format!("Authorization: Bearer {key}\r\n")
    });
    let request = format!(
        "{method} {path} HTTP/1.1\r\nHost: {address}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n{authorization}{origin}\r\n{body}",
        body.len()
    );
    socket.write_all(request.as_bytes()).await.unwrap();
    let mut response = Vec::new();
    tokio::time::timeout(Duration::from_secs(3), socket.read_to_end(&mut response))
        .await
        .unwrap()
        .unwrap();
    let response = String::from_utf8(response).unwrap();
    let (headers, body) = response.split_once("\r\n\r\n").unwrap();
    let status = headers.split_whitespace().nth(1).unwrap().parse().unwrap();
    (
        status,
        if body.is_empty() {
            Value::Null
        } else {
            serde_json::from_str(body).unwrap()
        },
    )
}

#[tokio::test]
async fn startup_reconciliation_does_not_block_light_controls_or_grant_unauthorized_jobs() {
    let broker = common::TestBroker::start().await;
    let observer = common::TestClient::connect(&broker, "provisioning-observer").await;
    let room_topic = "zigbee2mqtt/hue-lz-kitchen-cooker/set";
    observer.subscribe(room_topic).await;
    let config = common::fixtures::kitchen_config();
    let worker_mqtt = MqttConfig::new("127.0.0.1", broker.port, "test", "", "provisioning-worker");
    let (worker, worker_task) = ProvisioningHandle::spawn(
        Arc::new(config.clone()),
        worker_mqtt,
        "ws://127.0.0.1:1".into(),
        ProvisionOptions {
            timeout: Duration::from_secs(20),
            fetch_attempts: 1,
            ..ProvisionOptions::default()
        },
    );
    let (commands, _command_rx) = mpsc::channel(64);
    let (updates, _) = broadcast::channel(256);
    let directory = tempfile::tempdir().unwrap();
    let history = HeatingHistory::open(&directory.path().join("history.db"))
        .await
        .unwrap();
    let (address, web_task) = bind_and_start_web_server(
        "127.0.0.1:0".parse().unwrap(),
        commands,
        updates,
        directory.path().into(),
        None,
        history,
        Some(ProvisioningWeb::new(worker, Some(FIXTURE_KEY.into())).unwrap()),
    )
    .await
    .unwrap();
    let shutdown = common::spawn_daemon(config, &broker, Arc::new(FakeClock::new(12)));
    let path = "/api/provisioning";
    let (status, snapshot) = http(address, "GET", path, None, "").await;
    assert_eq!(status, 200);
    assert_eq!(snapshot["admin_configured"], true);
    assert_eq!(snapshot["provisioning"]["phase"], "reconciling");
    assert_eq!(
        snapshot["provisioning"]["reconciliation_finished_at"],
        Value::Null
    );
    assert_eq!(
        snapshot["provisioning"]["scene_history"],
        serde_json::json!([])
    );
    let device_results = snapshot["provisioning"]["device_results"]
        .as_array()
        .unwrap();
    assert!(
        device_results
            .iter()
            .any(|row| row["id"] == "hue-ts-foo" && row["kind"] == "switch")
    );
    assert!(
        device_results
            .iter()
            .any(|row| row["id"] == "hue-l-cooker" && row["kind"] == "light")
    );
    assert!(!snapshot.to_string().contains(FIXTURE_KEY));
    let scan_path = format!("{path}/scan");
    assert_eq!(
        http(address, "POST", &scan_path, None, r#"{"room":null}"#)
            .await
            .0,
        401
    );
    assert_eq!(
        http(
            address,
            "POST",
            &scan_path,
            Some(FIXTURE_KEY),
            r#"{"room":null}"#
        )
        .await
        .0,
        409
    );
    let repair_path = format!("{path}/repair");
    let repair = r#"{"review":"d40a97e8-615b-4ee0-8d6e-872ce8bcccc1","selected":[]}"#;
    assert_eq!(
        http(address, "POST", &repair_path, None, repair).await.0,
        401
    );

    let action_topic = "zigbee2mqtt/hue-ts-foo/action";
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while observer.inbox.count(room_topic).await == 0 {
        assert!(
            tokio::time::Instant::now() < deadline,
            "light control did not reach MQTT"
        );
        observer.publish(action_topic, "press_2").await;
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
    let first = observer
        .inbox
        .wait_for(room_topic, 1, Duration::from_secs(1))
        .await;
    let command: Value = serde_json::from_slice(&first[0]).unwrap();
    assert_eq!(command["scene_recall"], 1);
    let (_, snapshot) = http(address, "GET", path, None, "").await;
    assert_eq!(snapshot["provisioning"]["phase"], "reconciling");
    shutdown.send(()).await.unwrap();
    web_task.abort();
    worker_task.abort();
}

#[tokio::test]
async fn only_the_current_scan_revision_can_authorize_a_repair() {
    let broker = common::TestBroker::start().await;
    let config = serde_json::from_value(serde_json::json!({"rooms": []})).unwrap();
    let mqtt = MqttConfig::new("127.0.0.1", broker.port, "test", "", "empty-provisioning");
    let (worker, task) = ProvisioningHandle::spawn(
        Arc::new(config),
        mqtt,
        "ws://127.0.0.1:1".into(),
        ProvisionOptions {
            timeout: Duration::from_millis(100),
            fetch_attempts: 1,
            fetch_retry: Duration::ZERO,
            ..ProvisionOptions::default()
        },
    );
    let receive_review = || async {
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let snapshot = worker.snapshot();
                if snapshot.phase == Phase::Idle
                    && let Some(review) = snapshot.review
                {
                    return review;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("scan did not finish")
    };
    let first = receive_review().await;
    assert_eq!(
        worker.repair(first, vec![]),
        Err(RequestError::InvalidSelection)
    );
    worker.scan(None).unwrap();
    let second = receive_review().await;
    assert_ne!(first, second);
    assert_eq!(worker.repair(first, vec![]), Err(RequestError::StaleReview));
    task.abort();
}

#[tokio::test]
async fn only_explicit_trusted_network_mode_accepts_keyless_same_origin_jobs() {
    let broker = common::TestBroker::start().await;
    let config = serde_json::from_value(serde_json::json!({"rooms": []})).unwrap();
    let mqtt = MqttConfig::new("127.0.0.1", broker.port, "test", "", "trusted-provisioning");
    let (worker, task) = ProvisioningHandle::spawn(
        Arc::new(config),
        mqtt,
        "ws://127.0.0.1:1".into(),
        ProvisionOptions {
            timeout: Duration::from_millis(100),
            fetch_attempts: 1,
            fetch_retry: Duration::ZERO,
            ..ProvisionOptions::default()
        },
    );
    tokio::time::timeout(Duration::from_secs(3), async {
        while worker.snapshot().phase != Phase::Idle {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("worker did not finish startup");
    let directory = tempfile::tempdir().unwrap();
    let history = HeatingHistory::open(&directory.path().join("history.db"))
        .await
        .unwrap();
    for (access, expected) in [
        (ProvisioningWeb::new(worker.clone(), None).unwrap(), 403),
        (ProvisioningWeb::trusted_network(worker.clone()), 202),
    ] {
        let (commands, _command_rx) = mpsc::channel(1);
        let (updates, _) = broadcast::channel(1);
        let (address, web_task) = bind_and_start_web_server(
            "127.0.0.1:0".parse().unwrap(),
            commands,
            updates,
            directory.path().into(),
            None,
            history.clone(),
            Some(access),
        )
        .await
        .unwrap();
        let (_, snapshot) = http(address, "GET", "/api/provisioning", None, "").await;
        assert_eq!(snapshot["trusted_network"], expected == 202);
        assert_eq!(snapshot["admin_configured"], false);
        let scan = "/api/provisioning/scan";
        let body = r#"{"room":null}"#;
        assert_eq!(
            http_with_origin(
                address,
                "POST",
                scan,
                None,
                body,
                Some("https://other.invalid")
            )
            .await
            .0,
            403
        );
        assert_eq!(
            http_with_origin(
                address,
                "POST",
                scan,
                None,
                body,
                Some(&format!("http://{address}"))
            )
            .await
            .0,
            expected
        );
        web_task.abort();
    }
    task.abort();
}
