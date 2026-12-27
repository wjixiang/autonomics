//! Keep the scoped member endpoint separate from the gateway administrator endpoint.
use axum::{
    Json, Router,
    extract::State,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::post,
};
use bib_base::BibShared;
use serde_json::{Value, json};

pub fn admin(shared: BibShared) -> Router {
    Router::new()
        .route("/api/v1/replica/admin", post(provision))
        .with_state(shared)
}
pub fn members(shared: BibShared) -> Router {
    Router::new()
        .route("/api/v1/replica", post(exchange))
        .with_state(shared)
}
#[utoipa::path(post,path="/api/v1/replica/admin",tag="bibliography",operation_id="replica_admin",summary="Provision or rekey an isolated replica library (Gateway administrator)",request_body=Value,responses((status=200,body=Value)))]
pub(crate) async fn provision(
    State(shared): State<BibShared>,
    Json(body): Json<Value>,
) -> Response {
    answer(shared.replica(true, String::new(), body).await)
}
#[utoipa::path(post,path="/api/v1/replica",tag="bibliography",operation_id="replica_exchange",summary="Library-scoped replica exchange (X-Library-Key)",request_body=Value,responses((status=200,body=Value),(status=403,description="Missing or revoked membership"),(status=409,description="Stale or conflicting operation")))]
pub(crate) async fn exchange(
    State(shared): State<BibShared>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let key = headers
        .get("x-library-key")
        .and_then(|h| h.to_str().ok())
        .unwrap_or_default()
        .to_owned();
    answer(shared.replica(false, key, body).await)
}
fn answer(result: bib_base::Result<Value>) -> Response {
    let data = result.unwrap_or_else(|e| {
        tracing::error!("Replica storage error: {}", e);
        json!({"error":"storage"})
    });
    let status = match data["error"].as_str() {
        None => StatusCode::OK,
        Some("denied" | "repair" | "frozen") => StatusCode::FORBIDDEN,
        Some("storage") => StatusCode::INTERNAL_SERVER_ERROR,
        Some("invalid") => StatusCode::BAD_REQUEST,
        _ => StatusCode::CONFLICT,
    };
    (status, [("cache-control", "no-store")], Json(data)).into_response()
}
