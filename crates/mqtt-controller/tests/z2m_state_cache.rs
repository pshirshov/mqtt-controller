use std::time::Duration;

use mqtt_controller::mqtt::z2m_api::{StateCacheError, fetch_device_states};
use tokio::io::AsyncReadExt;
use tokio::net::TcpListener;
use tokio::sync::oneshot;

#[tokio::test]
async fn state_cache_attempt_bounds_an_unfinished_websocket_upgrade() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("ws://{}/api", listener.local_addr().unwrap());
    let (observed, attempted) = oneshot::channel();
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut bytes = [0; 4];
        socket.read_exact(&mut bytes).await.unwrap();
        observed.send(bytes).unwrap();
        // Keep the accepted TCP socket open without completing the upgrade.
        std::future::pending::<()>().await;
        drop(socket);
    });
    let timeout = Duration::from_millis(50);
    let outcome = tokio::time::timeout(
        Duration::from_secs(2),
        fetch_device_states(&endpoint, timeout),
    )
    .await;
    assert_eq!(attempted.await.unwrap(), *b"GET ");
    server.abort();
    assert!(
        matches!(outcome, Ok(Err(StateCacheError::Timeout(waited))) if waited == timeout),
        "the configured attempt should time out after the SYN and HTTP request: {outcome:?}"
    );
}
