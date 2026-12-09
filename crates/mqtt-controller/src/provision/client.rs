//! Z2m bridge client used by the provisioner. Wraps rumqttc with two
//! features the daemon doesn't need:
//!
//!   * **Inventory fetch.** `fetch_groups` / `fetch_devices` re-subscribe
//!     to the relevant retained-message topics and parse the JSON list
//!     payload z2m publishes there. Re-subscribing is the trick to force
//!     mosquitto to redeliver the retained message after the first read.
//!
//!   * **Request/response correlation.** z2m publishes responses on
//!     `bridge/response/...` and tags them with the `transaction` field
//!     from the request. We allocate a unique txn id per request and
//!     park a oneshot waiting for the matching response.
//!
//! Same shape as the Python `Z2mClient` in the old `pkg/hue-setup/hue_setup.py`,
//! just with tokio primitives instead of threading.Event / Lock.

use std::collections::HashMap;
use std::sync::{Arc, Mutex as SyncMutex};
use std::time::Duration;

use rumqttc::{AsyncClient, EventLoop, QoS};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use thiserror::Error;
use tokio::sync::{Mutex, Notify, oneshot};
use tokio::task::JoinHandle;

use crate::config::scenes::Scene;
use crate::mqtt::MqttConfig;
use crate::mqtt::codec::bridge;

use super::scene_readback::{SceneDesired, SceneTargetKey};

const REQUEST_PREFIX: &str = "zigbee2mqtt/bridge/request/";
const SCENE_VIEW_REQUEST: &str = "zigbee2mqtt/bridge/request/device/scene/view";
const SCENE_PROBE_TIMEOUT: Duration = Duration::from_secs(3);
pub(super) const SCENE_ADD_EPSILON: f64 = 1e-4;

#[derive(Debug, Error)]
pub enum Z2mClientError {
    #[error("rumqttc client error: {0}")]
    Client(#[from] rumqttc::ClientError),

    #[error("mqtt connect timed out after {0:?}")]
    ConnectTimeout(Duration),

    #[error("request to {topic} timed out after {timeout:?}")]
    RequestTimeout { topic: String, timeout: Duration },

    #[error("z2m rejected request to {topic}: {message}")]
    RequestRejected { topic: String, message: String },

    #[error("scene operations require a dedicated MQTT connection")]
    NotSceneConnection,

    #[error("payload encode failed: {0}")]
    Encode(#[from] serde_json::Error),

    #[error("retained-message fetch on {topic} timed out after {timeout:?}")]
    FetchTimeout { topic: String, timeout: Duration },

    #[error("retained payload on {topic} is not the expected JSON shape: {detail}")]
    BadPayload { topic: String, detail: String },
}

/// Bridge response envelope. z2m sends `{"status":"ok"|"error","data":...,
/// "error":"...","transaction":"..."}`.
#[derive(Debug, Clone, Deserialize)]
struct Z2mResponse {
    status: String,
    data: Option<Value>,
    error: Option<String>,
    transaction: Option<String>,
}

/// One device entry from `bridge/devices`. Same shape z2m publishes;
/// extra fields are ignored.
#[derive(Debug, Clone, Deserialize)]
pub struct ExistingDevice {
    pub ieee_address: String,
    pub friendly_name: String,
    /// Device description from z2m configuration. Empty string when
    /// absent or explicitly blank.
    pub description: String,
}

/// One member entry inside an existing group.
#[derive(Debug, Clone, Deserialize)]
pub struct ExistingMember {
    pub ieee_address: String,
    pub endpoint: u32,
}

impl ExistingMember {
    pub fn as_key(&self) -> String {
        format!("{}/{}", self.ieee_address, self.endpoint)
    }
}

/// One scene entry inside an existing group.
#[derive(Debug, Clone, Deserialize)]
pub struct ExistingScene {
    pub id: u8,
    pub name: String,
}

/// One group from `bridge/groups`.
#[derive(Debug, Clone, Deserialize)]
pub struct ExistingGroup {
    pub id: u8,
    pub friendly_name: String,
    #[serde(default)]
    pub members: Vec<ExistingMember>,
    #[serde(default)]
    pub scenes: Vec<ExistingScene>,
}

/// Shared state used by the spawned event-loop task to fan out messages
/// to waiters.
struct Shared {
    requests: SyncMutex<PendingRequests>,

    /// Latest payload received per topic, plus a Notify the event loop
    /// fires whenever the payload changes. Lets `fetch_retained` either
    /// pick up an already-arrived retained message immediately or wait
    /// for the next delivery without races. Mirrors how the python
    /// `Z2mClient` stored `_groups_payload` + `_groups_event`, but
    /// generalized to any topic instead of two hardcoded ones.
    topic_cache: Mutex<HashMap<String, TopicCacheEntry>>,
}

type ResponseKey = (String, String); // response topic, transaction
type PendingRequests = HashMap<ResponseKey, oneshot::Sender<Z2mResponse>>;

/// Removes the pending waiter even when a caller cancels an in-flight request.
struct RequestRegistration<'a> {
    requests: &'a SyncMutex<PendingRequests>,
    key: ResponseKey,
}

impl Drop for RequestRegistration<'_> {
    fn drop(&mut self) {
        self.requests
            .lock()
            .expect("requests mutex")
            .remove(&self.key);
    }
}

#[derive(Default)]
struct TopicCacheEntry {
    payload: Option<Vec<u8>>,
    notify: Arc<Notify>,
}

/// MQTT request/response client used by the provisioner.
pub struct Z2mClient {
    client: AsyncClient,
    shared: Arc<Shared>,
    event_task: JoinHandle<()>,
    timeout: Duration,
    scene_connection: bool,
}

impl Z2mClient {
    /// Connect, subscribe to the bridge topics we'll need, and start
    /// the event-loop task.
    ///
    /// We eagerly subscribe to `bridge/groups`, `bridge/devices`, and
    /// `bridge/response/#` here so the broker delivers any retained
    /// messages right away — `fetch_groups` / `fetch_devices` then read
    /// from the topic cache (or wait for the next delivery via the
    /// per-topic Notify). Mirrors the python `_on_connect` shape; we
    /// previously deferred subscribes until fetch time, which produced
    /// a subtle race against rumqttc's outgoing-request queue and made
    /// fetches time out against real mosquitto.
    pub async fn connect(config: MqttConfig, timeout: Duration) -> Result<Self, Z2mClientError> {
        Self::connect_inner(config, timeout, false).await
    }

    /// Dedicated connection for bounded scene jobs. Never reconnect: a
    /// queued scene mutation must not survive the connection on which the
    /// read-before-write evidence was obtained.
    pub async fn connect_scene(
        config: MqttConfig,
        timeout: Duration,
    ) -> Result<Self, Z2mClientError> {
        Self::connect_inner(config, timeout, true).await
    }

    async fn connect_inner(
        config: MqttConfig,
        timeout: Duration,
        scene_connection: bool,
    ) -> Result<Self, Z2mClientError> {
        // Sequential request/response usage; small inflight is fine.
        let (client, eventloop) = config.build_client(20, 100);

        let shared = Arc::new(Shared {
            requests: SyncMutex::new(HashMap::new()),
            topic_cache: Mutex::new(HashMap::new()),
        });
        // Pre-create the topic cache entries so the fetch path always
        // finds an Arc<Notify> to wait on, even if the eventloop hasn't
        // received any publishes yet.
        {
            let mut guard = shared.topic_cache.lock().await;
            for topic in [bridge::GROUPS, bridge::DEVICES] {
                guard.insert(topic.to_string(), TopicCacheEntry::default());
            }
        }

        let shared_for_loop = shared.clone();

        // Spawn the event loop FIRST, then queue subscribes. rumqttc's
        // AsyncClient::subscribe just enqueues a request on the outgoing
        // channel; the eventloop has to be polling to drain that channel
        // and actually send the SUBSCRIBE packet. Spawning the loop
        // first guarantees the queue gets drained as soon as we add to it.
        let connect_signal = Arc::new(tokio::sync::Notify::new());
        let connect_signal_for_loop = connect_signal.clone();
        let event_task = tokio::spawn(run_event_loop(
            eventloop,
            shared_for_loop,
            connect_signal_for_loop,
            scene_connection,
        ));
        let connection = Self {
            client,
            shared,
            event_task,
            timeout,
            scene_connection,
        };

        // Wait for CONNACK before issuing subscribes — until then,
        // rumqttc holds back the outgoing queue.
        match tokio::time::timeout(timeout, connect_signal.notified()).await {
            Ok(()) => {}
            Err(_) => return Err(Z2mClientError::ConnectTimeout(timeout)),
        }

        // Subscribe to all the bridge topics we care about. The broker
        // delivers any retained messages right after the SUBACK; the
        // eventloop's Publish handler drops them into `topic_cache`.
        for topic in [bridge::GROUPS, bridge::DEVICES] {
            tracing::debug!(topic, "z2m-client: subscribing");
            connection.client.subscribe(topic, QoS::AtLeastOnce).await?;
        }
        connection
            .client
            .subscribe(format!("{}#", bridge::RESPONSE_PREFIX), QoS::AtLeastOnce)
            .await?;

        Ok(connection)
    }

    pub async fn shutdown(mut self) {
        // The loop exits on Outgoing::Disconnect; the drop guard also
        // covers a disconnected or stalled TCP stream and canceled jobs.
        let _ = tokio::time::timeout(self.timeout, async {
            if self.client.disconnect().await.is_ok() {
                let _ = (&mut self.event_task).await;
            }
        })
        .await;
    }

    /// Publish a `bridge/request/...` payload with a fresh transaction
    /// id and wait for the matching `bridge/response/...` reply.
    async fn request(&self, topic: &str, body: Value) -> Result<Z2mResponse, Z2mClientError> {
        self.request_with_timeout(topic, body, self.timeout).await
    }

    async fn request_with_timeout(
        &self,
        topic: &str,
        mut body: Value,
        timeout: Duration,
    ) -> Result<Z2mResponse, Z2mClientError> {
        // IDs must not repeat across jobs/connections, including process restarts.
        let txn = uuid::Uuid::new_v4().to_string();
        let route = topic
            .strip_prefix(REQUEST_PREFIX)
            .expect("fixed bridge request topic");
        let key = (format!("{}{route}", bridge::RESPONSE_PREFIX), txn.clone());
        body.as_object_mut()
            .expect("request body is always an object")
            .insert("transaction".into(), Value::String(txn));
        let payload = serde_json::to_vec(&body)?;

        let (tx, rx) = oneshot::channel();
        self.shared
            .requests
            .lock()
            .expect("requests mutex")
            .insert(key.clone(), tx);
        let _waiter = RequestRegistration {
            requests: &self.shared.requests,
            key,
        };
        let resp = tokio::time::timeout(timeout, async {
            self.client
                .publish(topic, QoS::AtLeastOnce, false, payload)
                .await?;
            rx.await.map_err(|_| Z2mClientError::RequestRejected {
                topic: topic.to_string(),
                message: "z2m client dropped the response channel".into(),
            })
        })
        .await
        .map_err(|_| Z2mClientError::RequestTimeout {
            topic: topic.to_string(),
            timeout,
        })??;

        if resp.status != "ok" {
            return Err(Z2mClientError::RequestRejected {
                topic: topic.to_string(),
                message: resp.error.unwrap_or_else(|| "unknown error".into()),
            });
        }
        Ok(resp)
    }

    pub(super) fn require_scene_connection(&self) -> Result<(), Z2mClientError> {
        if self.scene_connection {
            Ok(())
        } else {
            Err(Z2mClientError::NotSceneConnection)
        }
    }

    pub(super) async fn probe_scene_view(&self) -> Result<(), Z2mClientError> {
        self.require_scene_connection()?;
        let probe = self
            .request_with_timeout(
                SCENE_VIEW_REQUEST,
                serde_json::json!({"probe": true}),
                self.timeout.min(SCENE_PROBE_TIMEOUT),
            )
            .await?;
        if probe
            .data
            .and_then(|data| data.get("scene_view_version").and_then(Value::as_u64))
            == Some(1)
        {
            Ok(())
        } else {
            Err(Z2mClientError::BadPayload {
                topic: SCENE_VIEW_REQUEST.into(),
                detail: "expected scene_view_version 1".into(),
            })
        }
    }

    pub(super) async fn view_scene(
        &self,
        target: &SceneTargetKey,
        desired: &SceneDesired,
    ) -> Result<Value, Z2mClientError> {
        self.require_scene_connection()?;
        self.request(
            SCENE_VIEW_REQUEST,
            serde_json::json!({
                "id": target.ieee_address,
                "endpoint": target.endpoint,
                "group_id": target.group_id,
                "scene_id": target.scene_id,
                "desired": desired,
            }),
        )
        .await?
        .data
        .ok_or_else(|| Z2mClientError::BadPayload {
            topic: SCENE_VIEW_REQUEST.into(),
            detail: "missing scene view data".into(),
        })
    }

    /// Read the latest payload received on `topic`. If a payload is
    /// already cached (because the broker delivered the retained
    /// message right after we subscribed at connect time), this
    /// returns immediately. Otherwise we wait up to `self.timeout`
    /// for the next delivery on the topic.
    ///
    /// `force_refresh` triggers an unsubscribe+subscribe cycle to make
    /// the broker re-deliver the retained message. Used by
    /// `fetch_*_fresh` after a mutation, when the cached copy is
    /// known stale.
    async fn fetch_retained(
        &self,
        topic: &str,
        force_refresh: bool,
    ) -> Result<Vec<u8>, Z2mClientError> {
        let notify = {
            let mut guard = self.shared.topic_cache.lock().await;
            let entry = guard.entry(topic.to_string()).or_default();
            if force_refresh {
                entry.payload = None;
            }
            entry.notify.clone()
        };
        tokio::time::timeout(self.timeout, async {
            if force_refresh {
                tracing::debug!(
                    topic,
                    "z2m-client: forcing refresh via unsubscribe+subscribe"
                );
                self.client.unsubscribe(topic).await?;
                self.client.subscribe(topic, QoS::AtLeastOnce).await?;
            }
            loop {
                // Register before reading the cache so a publish between
                // the cache check and the await cannot strand this waiter.
                let waiter = notify.notified();
                if let Some(payload) = self
                    .shared
                    .topic_cache
                    .lock()
                    .await
                    .get(topic)
                    .and_then(|entry| entry.payload.clone())
                {
                    return Ok(payload);
                }
                waiter.await;
            }
        })
        .await
        .map_err(|_| Z2mClientError::FetchTimeout {
            topic: topic.into(),
            timeout: self.timeout,
        })?
    }

    /// Read the current group inventory. Uses the cached payload if
    /// available; otherwise waits for the broker to deliver the
    /// retained message after our connect-time subscribe.
    pub async fn fetch_groups(&self) -> Result<Vec<ExistingGroup>, Z2mClientError> {
        self.fetch_groups_inner(false).await
    }

    /// Force a fresh re-delivery of bridge/groups via unsubscribe+
    /// subscribe. Used after a mutation that invalidates the cache
    /// (group create/rename/remove).
    pub async fn fetch_groups_fresh(&self) -> Result<Vec<ExistingGroup>, Z2mClientError> {
        self.fetch_groups_inner(true).await
    }

    async fn fetch_groups_inner(
        &self,
        force_refresh: bool,
    ) -> Result<Vec<ExistingGroup>, Z2mClientError> {
        let payload = self.fetch_retained(bridge::GROUPS, force_refresh).await?;
        serde_json::from_slice(&payload).map_err(|e| Z2mClientError::BadPayload {
            topic: bridge::GROUPS.into(),
            detail: e.to_string(),
        })
    }

    /// Read the current device inventory.
    pub async fn fetch_devices(&self) -> Result<Vec<ExistingDevice>, Z2mClientError> {
        let payload = self.fetch_retained(bridge::DEVICES, false).await?;
        // z2m may include partial entries; tolerate them by filtering.
        let raw: Value = serde_json::from_slice(&payload).map_err(|e| {
            Z2mClientError::BadPayload {
                topic: bridge::DEVICES.into(),
                detail: e.to_string(),
            }
        })?;
        let array = raw
            .as_array()
            .ok_or_else(|| Z2mClientError::BadPayload {
                topic: bridge::DEVICES.into(),
                detail: "expected JSON array".into(),
            })?;
        let mut out = Vec::with_capacity(array.len());
        for entry in array {
            let Some(obj) = entry.as_object() else { continue };
            let (Some(ieee), Some(name)) = (
                obj.get("ieee_address").and_then(|v| v.as_str()),
                obj.get("friendly_name").and_then(|v| v.as_str()),
            ) else {
                continue;
            };
            let description = obj
                .get("description")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            out.push(ExistingDevice {
                ieee_address: ieee.to_string(),
                friendly_name: name.to_string(),
                description,
            });
        }
        Ok(out)
    }

    pub async fn rename_device(&self, current: &str, new: &str) -> Result<(), Z2mClientError> {
        self.request(
            "zigbee2mqtt/bridge/request/device/rename",
            serde_json::json!({
                "from": current,
                "to": new,
                "homeassistant_rename": true,
            }),
        )
        .await?;
        Ok(())
    }

    pub async fn add_group(&self, friendly_name: &str, id: u8) -> Result<(), Z2mClientError> {
        self.request(
            "zigbee2mqtt/bridge/request/group/add",
            serde_json::json!({
                "friendly_name": friendly_name,
                "id": id.to_string(),
            }),
        )
        .await?;
        Ok(())
    }

    pub async fn rename_group(&self, current: &str, new: &str) -> Result<(), Z2mClientError> {
        self.request(
            "zigbee2mqtt/bridge/request/group/rename",
            serde_json::json!({
                "from": current,
                "to": new,
            }),
        )
        .await?;
        Ok(())
    }

    pub async fn remove_group(
        &self,
        friendly_name: &str,
        force: bool,
    ) -> Result<(), Z2mClientError> {
        self.request(
            "zigbee2mqtt/bridge/request/group/remove",
            serde_json::json!({
                "id": friendly_name,
                "force": force,
            }),
        )
        .await?;
        Ok(())
    }

    pub async fn add_member(
        &self,
        group: &str,
        device: &str,
        endpoint: u32,
    ) -> Result<(), Z2mClientError> {
        self.request(
            "zigbee2mqtt/bridge/request/group/members/add",
            serde_json::json!({
                "group": group,
                "device": device,
                "endpoint": endpoint,
            }),
        )
        .await?;
        Ok(())
    }

    pub async fn remove_member(
        &self,
        group: &str,
        device: &str,
        endpoint: u32,
    ) -> Result<(), Z2mClientError> {
        self.request(
            "zigbee2mqtt/bridge/request/group/members/remove",
            serde_json::json!({
                "group": group,
                "device": device,
                "endpoint": endpoint,
            }),
        )
        .await?;
        Ok(())
    }

    /// Queue the single approved unicast. QoS 0 avoids broker retransmits
    /// of the destructive remove/add converter, and a scene connection
    /// never retries queued messages after reconnect. Delivery is uncertain
    /// until a later physical read matches the intended scene.
    pub(super) fn add_targeted_scene(
        &self,
        target: &SceneTargetKey,
        scene: &Scene,
    ) -> Result<(), Z2mClientError> {
        self.require_scene_connection()?;
        let payload = SceneAddPayload::new(target.group_id, scene);
        let body = serde_json::json!({ "scene_add": payload });
        let topic = format!(
            "zigbee2mqtt/{}/{}/set",
            target.ieee_address, target.endpoint
        );
        self.client
            .try_publish(&topic, QoS::AtMostOnce, false, serde_json::to_vec(&body)?)?;
        Ok(())
    }

    /// Set device-level configuration via `bridge/request/device/options`.
    /// This is the bridge API endpoint for device metadata like
    /// `description`, `retain`, etc. — distinct from `set_device_options`
    /// which writes to the device's `/set` topic for runtime options.
    pub async fn set_device_bridge_options(
        &self,
        id: &str,
        options: &Value,
    ) -> Result<(), Z2mClientError> {
        self.request(
            "zigbee2mqtt/bridge/request/device/options",
            serde_json::json!({
                "id": id,
                "options": options,
            }),
        )
        .await?;
        Ok(())
    }

    /// Write a single set of options to a device's `/set` topic. Same
    /// shape as the python `set_device_options`.
    pub async fn set_device_options(
        &self,
        friendly_name: &str,
        options: &Value,
    ) -> Result<(), Z2mClientError> {
        let topic = format!("zigbee2mqtt/{friendly_name}/set");
        self.client
            .publish(&topic, QoS::AtLeastOnce, false, serde_json::to_vec(options)?)
            .await?;
        Ok(())
    }
}

/// Wire body for `scene_add`. Constructed from a [`Scene`]; the
/// transition gets the +1e-4 epsilon so the value serializes as a float
/// rather than an integer (which steers z2m's converter into the
/// `enhancedAdd` path).
#[derive(Debug, Serialize)]
struct SceneAddPayload {
    #[serde(rename = "ID")]
    id: u8,
    group_id: u8,
    name: String,
    transition: f64,
    state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    brightness: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    color_temp: Option<u16>,
}

impl SceneAddPayload {
    fn new(group_id: u8, s: &Scene) -> Self {
        Self {
            id: s.id,
            group_id,
            name: s.name.clone(),
            transition: s.transition + SCENE_ADD_EPSILON,
            state: s.state.clone(),
            brightness: s.brightness,
            color_temp: s.color_temp,
        }
    }
}

async fn run_event_loop(
    mut eventloop: EventLoop,
    shared: Arc<Shared>,
    connect_signal: Arc<tokio::sync::Notify>,
    scene_connection: bool,
) {
    let mut signaled = false;
    loop {
        match eventloop.poll().await {
            Ok(rumqttc::Event::Incoming(rumqttc::Packet::ConnAck(_))) => {
                if !signaled {
                    connect_signal.notify_one();
                    signaled = true;
                }
            }
            Ok(rumqttc::Event::Incoming(rumqttc::Packet::Publish(p))) => {
                let topic = p.topic.clone();
                tracing::debug!(
                    topic = %topic,
                    bytes = p.payload.len(),
                    retain = p.retain,
                    "z2m-client: received publish"
                );
                if topic.starts_with(bridge::RESPONSE_PREFIX) {
                    if !p.retain
                        && let Ok(resp) = serde_json::from_slice::<Z2mResponse>(&p.payload)
                        && let Some(txn) = &resp.transaction
                    {
                        let waiter = shared
                            .requests
                            .lock()
                            .expect("requests mutex")
                            .remove(&(topic, txn.clone()));
                        if let Some(tx) = waiter {
                            let _ = tx.send(resp);
                        }
                    }
                    continue;
                }
                // General topic-cache dispatch. Update the cache entry
                // and fire its Notify so any pending fetch_retained
                // wakes up.
                let notify = {
                    let mut guard = shared.topic_cache.lock().await;
                    let entry = guard
                        .entry(topic.clone())
                        .or_insert_with(TopicCacheEntry::default);
                    entry.payload = Some(p.payload.to_vec());
                    entry.notify.clone()
                };
                notify.notify_waiters();
            }
            Ok(rumqttc::Event::Outgoing(rumqttc::Outgoing::Disconnect)) => return,
            Ok(_) => {}
            Err(e) if scene_connection => {
                tracing::debug!(error = ?e, "closing disconnected scene job MQTT loop");
                shared.requests.lock().expect("requests mutex").clear();
                return;
            }
            Err(e) => {
                tracing::warn!(error = ?e, "z2m client event loop error; retrying after 1s");
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
        }
    }
}

impl Drop for Z2mClient {
    fn drop(&mut self) {
        self.event_task.abort();
    }
}
