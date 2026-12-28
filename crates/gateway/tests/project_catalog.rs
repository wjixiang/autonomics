use gateway::testing::start_test_gateway;
use reqwest::{Client, StatusCode};
use serde_json::{Value, json};
use std::time::Duration;

#[tokio::test]
async fn projects_survive_restart_and_reject_stale_or_invalid_replacements() {
    let gateway = start_test_gateway().await;
    let client = Client::new();
    let url = format!("http://{}/api/v1/projects", gateway.addr);
    let put = |body: Value| {
        client
            .put(&url)
            .bearer_auth(&gateway.token)
            .json(&body)
            .send()
    };
    let project = json!({"id":"alpha","name":"研究","archived":true,"showAllAcp":true,
        "goalIds":["g"],"taskIds":["t"],"workspaceIds":["w"]});
    let saved = put(json!({"revision":0,"projects":[project]}))
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(saved, json!({"revision":1,"projects":[project]}));
    let stale = put(json!({"revision":0,"projects":[]})).await.unwrap();
    assert_eq!(stale.status(), StatusCode::CONFLICT);
    for projects in [
        json!([]),
        json!([project, {"id":"global","name":"Reserved"}]),
        json!([project, {"id":"other","name":"研究"}]),
        json!([project, {"id":"alpha","name":"Duplicate"}]),
        json!([project, {"id":"other","name":"Links","goalIds":["g","g"]}]),
    ] {
        assert_eq!(
            put(json!({"revision":1,"projects":projects}))
                .await
                .unwrap()
                .status(),
            StatusCode::BAD_REQUEST
        );
    }
    let gateway = gateway.restart_after(Duration::ZERO).await;
    let restored = Client::new()
        .get(format!("http://{}/api/v1/projects", gateway.addr))
        .bearer_auth(&gateway.token)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(restored, saved);
    gateway.stop().await;
}
