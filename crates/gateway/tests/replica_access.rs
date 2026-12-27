use gateway::testing::start_gated_test_gateway;
use reqwest::{Client, StatusCode};
use serde_json::{Value, json};

#[tokio::test]
async fn member_credentials_only_authorize_the_replica_exchange() {
    let gateway = start_gated_test_gateway().await;
    let base = format!("http://{}", gateway.addr);
    let http = Client::new();
    let endpoint = format!("{base}/api/v1/replica");
    let admin = format!("{endpoint}/admin");
    let create = json!({"op":"create","name":"isolated"});
    assert_eq!(
        http.post(&admin)
            .json(&create)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    let library: Value = http
        .post(&admin)
        .bearer_auth(&gateway.token)
        .json(&create)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let key = library["key"].as_str().unwrap();
    let pull = json!({"op":"pull","protocol":1,"device":"phone"});
    assert_eq!(
        http.post(&endpoint)
            .bearer_auth(&gateway.token)
            .json(&pull)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        http.post(&admin)
            .header("x-library-key", key)
            .json(&create)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    for path in [
        "bib/articles",
        "bib/research-notes",
        "bib/maintenance/snapshots",
    ] {
        let response = http
            .get(format!("{base}/api/v1/{path}"))
            .header("x-library-key", key)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    }
    let result = http
        .post(&endpoint)
        .header("x-library-key", key)
        .json(&pull)
        .send()
        .await
        .unwrap();
    assert_eq!(result.status(), StatusCode::OK);
    assert_eq!(result.headers()["cache-control"], "no-store");
    for path in [
        "index.html",
        "worker.js",
        "mobile.js",
        "mobile.css",
        "pdf.worker.min.mjs",
    ] {
        let asset = http
            .get(format!("{base}/assets/replica/{path}"))
            .send()
            .await
            .unwrap();
        assert_eq!(asset.status(), StatusCode::OK);
        if path == "index.html" {
            assert!(
                asset.headers()["content-type"]
                    .to_str()
                    .unwrap()
                    .starts_with("text/html")
            )
        }
    }
    gateway.stop().await;
}
