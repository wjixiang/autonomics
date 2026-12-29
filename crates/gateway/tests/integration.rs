//! End-to-end tests for the gateway daemon: a real axum server on an
//! ephemeral port and a real `GatewayClient` and SSE pump.

use std::time::Duration;

use eventsource_stream::Eventsource;
use futures::StreamExt;
use gateway::client::{EventPump, GatewayClient};
use gateway::testing::{TEST_TIMEOUT, start_test_gateway};

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn bearer_token_gates_the_api() {
    let gateway_daemon = start_test_gateway().await;

    // Without the token: 401.
    let unauthenticated = GatewayClient::new(&gateway_daemon.addr.to_string(), None).unwrap();
    let err = unauthenticated.state().await.unwrap_err();
    assert_eq!(err.status().unwrap_or(0), 401);

    // With the token: fine.
    gateway_daemon.client().state().await.unwrap();
    gateway_daemon.stop().await;
}

/// The browser frontend must never carry the daemon's bearer token:
/// no HTML bootstrap, no JS global, no console output. The browser
/// authenticates with an `HttpOnly` session cookie instead.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn browser_never_sees_the_bearer_token() {
    let gateway_daemon = start_test_gateway().await;
    let base = format!("http://{}", gateway_daemon.addr);
    let http = reqwest::Client::new();
    let token = &gateway_daemon.token;

    // The served page carries no credential at all.
    let page = http.get(&base).send().await.unwrap().text().await.unwrap();
    assert!(!page.contains(token), "the page leaked the bearer token");
    assert!(
        !page.contains("__AUTONOMICS_GATEWAY_TOKEN__"),
        "the page still bootstraps a token global"
    );

    // The login endpoint does not echo the token either.
    let body = serde_json::json!({ "token": token });
    let response = http
        .post(format!("{base}/api/session"))
        .json(&body)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    let set_cookie = response
        .headers()
        .get(reqwest::header::SET_COOKIE)
        .expect("session cookie")
        .to_str()
        .unwrap()
        .to_owned();
    assert!(set_cookie.contains("HttpOnly"), "{set_cookie}");
    assert!(set_cookie.contains("SameSite=Strict"), "{set_cookie}");
    let text = response.text().await.unwrap();
    assert!(!text.contains(token), "the login response echoed the token");

    // The cookie alone opens the API.
    let cookie = set_cookie
        .split(';')
        .next()
        .expect("cookie pair")
        .to_owned();
    let authorized = http
        .get(format!("{base}/api/v1/state"))
        .header(reqwest::header::COOKIE, &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(authorized.status(), 200);

    // Without it: 401 — the cookie is the only browser credential.
    let anonymous = http
        .get(format!("{base}/api/v1/state"))
        .send()
        .await
        .unwrap();
    assert_eq!(anonymous.status(), 401);

    gateway_daemon.stop().await;
}

/// A wrong token must not mint a session.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn session_login_rejects_a_wrong_token() {
    let gateway_daemon = start_test_gateway().await;
    let base = format!("http://{}", gateway_daemon.addr);
    let http = reqwest::Client::new();

    let response = http
        .post(format!("{base}/api/session"))
        .json(&serde_json::json!({ "token": "not-the-token" }))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 401);
    assert!(
        response
            .headers()
            .get(reqwest::header::SET_COOKIE)
            .is_none(),
        "a rejected login must not set a cookie"
    );

    gateway_daemon.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn swagger_docs_expose_the_gateway_api() {
    let gateway_daemon = start_test_gateway().await;
    let base = format!("http://{}", gateway_daemon.addr);
    let http = reqwest::Client::new();

    let openapi: serde_json::Value = http
        .get(format!("{base}/api/v1/api-docs/openapi.json"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(openapi["info"]["title"], "Autonomics ARE Gateway API");
    assert!(openapi["paths"].as_object().unwrap().len() > 52);
    for (path, method) in [
        ("/api/v1/bib/articles", "get"),
        ("/api/v1/bib/articles/import", "post"),
        ("/api/v1/bib/articles/{id}/attachments", "post"),
        ("/api/v1/bib/collections", "get"),
        ("/api/v1/bib/search/sessions", "post"),
        ("/api/v1/bib/search/sessions/{id}/import", "post"),
        ("/api/v1/bib/import/preview", "post"),
        ("/api/v1/bib/rss/feeds", "get"),
    ] {
        assert!(
            openapi["paths"][path][method].is_object(),
            "missing bibliography operation {method} {path}"
        );
    }
    assert!(openapi["components"]["schemas"]["Article"].is_object());
    for name in ["TaskCommand", "ReviewInput"] {
        let fields = openapi["components"]["schemas"][name]["properties"]
            .as_object()
            .unwrap();
        assert!(fields.contains_key("version"));
        assert!(!fields.contains_key("reviewer"));
    }
    let expected_paths = [
        "/api/v1/gateway/status",
        "/api/v1/state",
        "/api/v1/acp/sessions",
        "/api/v1/embedding-config",
        "/api/v1/settings",
        "/api/v1/events",
    ];
    for path in expected_paths {
        assert!(
            openapi["paths"].as_object().unwrap().contains_key(path),
            "missing OpenAPI path: {path}"
        );
    }
    assert!(
        openapi["paths"]
            .as_object()
            .unwrap()
            .keys()
            .all(|path| !path.starts_with("/api/v1/skills")
                && !path.starts_with("/api/v1/model-config")
                && !path.starts_with("/api/v1/storage/agents")
                && !path.starts_with("/api/v1/agents/")
                && !matches!(
                    path.as_str(),
                    "/api/v1/profiles"
                        | "/api/v1/agents"
                        | "/api/v1/selection/rewrite"
                        | "/api/v1/acp/sessions/selection"
                )),
        "retired endpoints must not be advertised"
    );
    assert_eq!(
        openapi["components"]["securitySchemes"]["bearer_auth"]["type"],
        "http"
    );
    assert!(
        openapi["paths"]
            .as_object()
            .unwrap()
            .values()
            .flat_map(serde_json::Value::as_object)
            .flat_map(|operations| operations.values())
            .all(|operation| operation["security"][0]["bearer_auth"].is_array())
    );

    for path in [
        "/api/v1/skills/library",
        "/api/v1/skills/library/example",
        "/api/v1/profiles",
    ] {
        let response = http
            .get(format!("{base}{path}"))
            .bearer_auth(&gateway_daemon.token)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 404, "removed endpoint: {path}");
    }

    let swagger = http.get(format!("{base}/swagger-ui")).send().await.unwrap();
    assert!(swagger.status().is_success());
    assert!(swagger.text().await.unwrap().contains("swagger-ui"));

    // Documentation is metadata-only; operational endpoints stay guarded.
    let unauthorized = http
        .get(format!("{base}/api/v1/state"))
        .send()
        .await
        .unwrap();
    assert_eq!(unauthorized.status(), 401);

    gateway_daemon.stop().await;
}

/// The served catalog must carry the SDK's built-in provider presets —
/// thin clients (the GUI) have no in-process registry and would otherwise
/// show no built-in models at all (only storage rows such as ChatGPT's).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn wiki_write_is_published_as_a_wiki_frame() {
    let gateway_daemon = start_test_gateway().await;
    let base = format!("http://{}", gateway_daemon.addr);
    // Subscribe before writing: the stream does not replay pre-connect changes.
    let response = reqwest::Client::new()
        .get(format!("{base}/api/v1/events"))
        .bearer_auth(&gateway_daemon.token)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    let mut events = response.bytes_stream().eventsource();

    let id = uuid::Uuid::new_v4();
    gateway_daemon
        .infra
        .wiki
        .create_entry(wiki::storage::types::KnowledgeEntryData {
            id: id.to_string(),
            title: "SSE 词条".into(),
            alias: vec![],
            tags: vec![],
            content: "正文".into(),
            ctime: 1_000,
            mtime: 1_000,
        })
        .await
        .unwrap();

    let frame = tokio::time::timeout(TEST_TIMEOUT, async {
        loop {
            let event = events.next().await.expect("stream open").unwrap();
            if event.event == "wiki" {
                return event;
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&frame.data).unwrap(),
        serde_json::json!({ "kind": "created", "ids": [id.to_string()] })
    );
    gateway_daemon.stop().await;
}
