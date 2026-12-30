//! Route composition for the gateway HTTP API.

use std::sync::Arc;

use axum::Json;
use axum::Router;
use axum::routing::{get, post};
use serde_json::json;
use utoipa_swagger_ui::SwaggerUi;

use super::auth::{self, AuthContext, bearer_or_session};
use super::docs::ApiDoc;
use super::state::GatewayState;
use super::{
    acp, config, datalake, embedding, events, gui, hydration, lifecycle, mcp_relay, resources,
    settings,
};

/// Build the gateway API router. Routes are relative and mounted by the
/// caller under `/api/v1` (see [`router_with_bib`]).
pub fn api_router(state: GatewayState) -> Router {
    let router = Router::new();
    #[cfg(unix)]
    let router = router.merge(super::remote_hosts::routes());
    router
        .merge(acp::routes())
        .merge(crate::control_plane::routes())
        .route_layer(axum::middleware::from_fn_with_state(
            state.clone(),
            lifecycle::admit_work,
        ))
        .route(
            "/gateway/drain",
            get(lifecycle::drain_status).put(lifecycle::drain),
        )
        .merge(datalake::routes())
        .merge(resources::routes())
        // ── daemon lifecycle ──
        // No shutdown route: stopping the daemon goes through SIGTERM
        // (`scifleet serve stop`), never the API.
        .route("/gateway/status", get(lifecycle::gateway_status))
        // ── hydration ──
        .route("/state", get(hydration::get_state))
        .route("/events", get(events::get_events))
        .route(
            "/embedding/runtime",
            get(embedding::embedding_runtime).put(embedding::set_embedding_device),
        )
        .route(
            "/embedding/runtime/unload",
            post(embedding::unload_embedding),
        )
        .route(
            "/embedding/installations",
            post(embedding::install_embedding),
        )
        .route(
            "/embedding/installations/{id}",
            axum::routing::delete(embedding::remove_embedding),
        )
        .route("/embedding/jobs/{id}", get(embedding::embedding_job))
        .route(
            "/embedding/jobs/{id}/cancel",
            post(embedding::cancel_embedding),
        )
        .route(
            "/embedding/profiles/{id}/probe",
            post(embedding::probe_embedding),
        )
        .route("/embedding/catalog", get(embedding::embedding_catalog))
        .route(
            "/embedding/profiles",
            get(embedding::embedding_profiles).post(embedding::register_embedding_profile),
        )
        .route(
            "/embedding/profiles/default",
            axum::routing::put(embedding::set_default_embedding_profile),
        )
        .route(
            "/embedding-config",
            get(embedding::get_embedding_config).put(embedding::put_embedding_config),
        )
        // ── settings ──
        .route(
            "/settings",
            get(settings::get_settings).put(settings::put_setting),
        )
        // ── unified configuration ──
        .route("/config", get(config::get_config))
        .route(
            "/config/{namespace}",
            get(config::get_config_section).put(config::put_config_section),
        )
        .with_state(state)
}

pub(super) fn is_managed_wiki_path(path: &str) -> bool {
    path.ends_with("/search/v2") || path.contains("/search/semantic/v2")
}

async fn wiki_v2_auth(
    state: axum::extract::State<Arc<AuthContext>>,
    request: axum::extract::Request,
    next: axum::middleware::Next,
) -> Result<axum::response::Response, axum::response::Response> {
    let path = request.uri().path();
    if is_managed_wiki_path(path) {
        bearer_or_session(state, request, next).await
    } else {
        Ok(next.run(request).await)
    }
}

/// Compose the daemon's full public router: the gateway API under
/// `/api/v1`, the bib module under `/api/v1/bib`, the bib web frontend's
/// static routes, and `/api/health`.
///
/// Auth policy: the gateway API is always guarded — by the bearer
/// token (the env token when provided, else the generated token file)
/// or by a browser session cookie. The bib module keeps its documented
/// contract — open on loopback unless `SCIFLEET_HTTP_API_TOKEN` is
/// set, in which case that env token also guards it. Swagger UI and its
/// OpenAPI document are metadata-only and intentionally
/// browser-loadable; the operations they describe still require a
/// credential.
///
/// The session endpoints live at `/api/session`, *outside* the guarded
/// `/api/v1` nest: `POST /api/session` is how a browser exchanges the
/// bearer token for a session cookie, so it cannot sit behind the
/// guard it exists to satisfy.
#[allow(clippy::too_many_arguments)]
pub fn router_with_bib(
    state: GatewayState,
    gateway_token: String,
    bib_shared: bib_base::BibShared,
    wiki: Arc<wiki::service::WikiHandle>,
    env_token: Option<String>,
) -> Router {
    let auth = Arc::new(AuthContext::new(gateway_token));
    let mcp_relay_router = mcp_relay::router(state.acp.clone(), state.mcp.clone());
    let mcp_router = state
        .mcp
        .clone()
        .router()
        .layer(axum::middleware::from_fn_with_state(
            auth.clone(),
            bearer_or_session,
        ));
    let readiness = state.clone();
    let api = api_router(state).layer(axum::middleware::from_fn_with_state(
        auth.clone(),
        bearer_or_session,
    ));
    let docs = SwaggerUi::new("/swagger-ui").url(
        "/api/v1/api-docs/openapi.json",
        ApiDoc::for_server(
            env_token
                .as_ref()
                .is_some_and(|token| !token.trim().is_empty()),
        ),
    );
    let provision = api_server::replica::admin(bib_shared.clone()).layer(
        axum::middleware::from_fn_with_state(auth.clone(), bearer_or_session),
    );
    let members = api_server::replica::members(bib_shared.clone());
    let bib = api_server::bib::router(bib_shared).layer(axum::Extension(wiki.clone()));
    let wiki_router = api_server::wiki::router(wiki);
    let gated = env_token.filter(|t| !t.trim().is_empty());
    let bib = match gated {
        Some(_) => bib.layer(axum::middleware::from_fn_with_state(
            auth.clone(),
            bearer_or_session,
        )),
        None => bib,
    };
    let wiki_router = match gated {
        Some(_) => wiki_router.layer(axum::middleware::from_fn_with_state(
            auth.clone(),
            bearer_or_session,
        )),
        // Legacy Wiki endpoints retain the loopback contract. All new
        // inference and index controls require the gateway credential.
        None => wiki_router.layer(axum::middleware::from_fn_with_state(
            auth.clone(),
            wiki_v2_auth,
        )),
    };
    let session: Router = Router::new()
        .route(
            "/api/session",
            post(auth::login)
                .get(auth::session_status)
                .delete(auth::logout),
        )
        .with_state(auth.clone());
    Router::new()
        .merge(docs)
        .merge(provision)
        .merge(members)
        .merge(session)
        .merge(mcp_relay_router)
        .merge(mcp_router)
        .nest("/api/v1/bib", bib)
        .nest("/api/v1/wiki", wiki_router)
        .nest("/api/v1", api)
        .merge(
            gui::router().route_layer(axum::middleware::from_fn_with_state(
                readiness,
                lifecycle::check_ready,
            )),
        )
        .route("/api/health", get(health))
        .route("/api/v1", get(lifecycle::api_index))
}

pub(crate) async fn health() -> Json<serde_json::Value> {
    Json(json!({ "status": "ok", "gateway": true }))
}
