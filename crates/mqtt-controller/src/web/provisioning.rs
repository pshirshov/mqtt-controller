use axum::extract::{DefaultBodyLimit, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::{Json, Router, routing::get, routing::post};
use serde::Deserialize;
use subtle::ConstantTimeEq;
use uuid::Uuid;

use crate::provision::scene_readback::SceneTargetKey;
use crate::provision::worker::{ProvisioningHandle, RequestError};

const MAX_REQUEST_BYTES: usize = 64 * 1024;

#[derive(Clone)]
pub struct ProvisioningWeb {
    service: ProvisioningHandle,
    access: Access,
}

#[derive(Clone)]
enum Access {
    StatusOnly,
    AdminKey(String),
    TrustedNetwork,
}

impl ProvisioningWeb {
    pub fn new(service: ProvisioningHandle, admin_key: Option<String>) -> anyhow::Result<Self> {
        if let Some(key) = &admin_key {
            anyhow::ensure!(
                (32..=128).contains(&key.len())
                    && key
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-')),
                "Provisioning admin key must have 32–128 URL-safe ASCII characters"
            );
        }
        Ok(Self {
            service,
            access: admin_key.map_or(Access::StatusOnly, Access::AdminKey),
        })
    }

    pub fn trusted_network(service: ProvisioningHandle) -> Self {
        Self {
            service,
            access: Access::TrustedNetwork,
        }
    }

    fn authorize(&self, headers: &HeaderMap) -> Result<(), ApiError> {
        let expected = match &self.access {
            Access::StatusOnly => {
                return Err(ApiError(
                    StatusCode::FORBIDDEN,
                    "Provisioning access is not configured".into(),
                ));
            }
            Access::AdminKey(key) => key,
            Access::TrustedNetwork => return reject_cross_origin(headers),
        };
        let supplied = headers
            .get(header::AUTHORIZATION)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.strip_prefix("Bearer "));
        if supplied.is_some_and(|value| bool::from(value.as_bytes().ct_eq(expected.as_bytes()))) {
            Ok(())
        } else {
            Err(ApiError(
                StatusCode::UNAUTHORIZED,
                "Provisioning admin key required".into(),
            ))
        }
    }
}

fn reject_cross_origin(headers: &HeaderMap) -> Result<(), ApiError> {
    if let Some(origin) = headers.get(header::ORIGIN)
        && !origin
            .to_str()
            .ok()
            .and_then(|value| {
                value
                    .strip_prefix("http://")
                    .or_else(|| value.strip_prefix("https://"))
            })
            .is_some_and(|authority| {
                headers
                    .get(header::HOST)
                    .and_then(|host| host.to_str().ok())
                    .is_some_and(|host| host.eq_ignore_ascii_case(authority))
            })
    {
        return Err(ApiError(
            StatusCode::FORBIDDEN,
            "Cross-origin provisioning is not allowed".into(),
        ));
    }
    Ok(())
}

pub(super) fn router(state: ProvisioningWeb) -> Router {
    Router::new()
        .route("/api/provisioning", get(snapshot))
        .route("/api/provisioning/scan", post(scan))
        .route("/api/provisioning/repair", post(repair))
        .layer(DefaultBodyLimit::max(MAX_REQUEST_BYTES))
        .with_state(state)
}

async fn snapshot(State(web): State<ProvisioningWeb>) -> Response {
    (
        [(header::CACHE_CONTROL, "no-store")],
        Json(serde_json::json!({
            "admin_configured": matches!(web.access, Access::AdminKey(_)),
            "trusted_network": matches!(web.access, Access::TrustedNetwork),
            "provisioning": web.service.snapshot(),
        })),
    )
        .into_response()
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ScanRequest {
    room: Option<String>,
}

async fn scan(
    State(web): State<ProvisioningWeb>,
    headers: HeaderMap,
    Json(request): Json<ScanRequest>,
) -> Result<StatusCode, ApiError> {
    web.authorize(&headers)?;
    web.service.scan(request.room)?;
    Ok(StatusCode::ACCEPTED)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RepairRequest {
    review: Uuid,
    selected: Vec<SceneTargetKey>,
}

async fn repair(
    State(web): State<ProvisioningWeb>,
    headers: HeaderMap,
    Json(request): Json<RepairRequest>,
) -> Result<StatusCode, ApiError> {
    web.authorize(&headers)?;
    web.service.repair(request.review, request.selected)?;
    Ok(StatusCode::ACCEPTED)
}

struct ApiError(StatusCode, String);

impl From<RequestError> for ApiError {
    fn from(error: RequestError) -> Self {
        let status = match error {
            RequestError::Busy | RequestError::StaleReview => StatusCode::CONFLICT,
            RequestError::UnknownRoom | RequestError::InvalidSelection => {
                StatusCode::UNPROCESSABLE_ENTITY
            }
            RequestError::Unavailable => StatusCode::SERVICE_UNAVAILABLE,
        };
        Self(status, error.to_string())
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.0, Json(serde_json::json!({"error": self.1}))).into_response()
    }
}
