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
    let workspaces = format!("http://{}/api/v1/acp/workspaces", gateway.addr);
    let workspace = client
        .post(&workspaces)
        .bearer_auth(&gateway.token)
        .json(&json!({"name":"Study"}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    let id = &workspace["id"];
    let project = json!({"id":"alpha","name":"研究","archived":true,
        "goalIds":["g"],"taskIds":["t"],"workspaceId":id});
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
    let workspace_url = format!("{workspaces}/{}", id.as_str().unwrap());
    assert_eq!(
        client
            .delete(&workspace_url)
            .bearer_auth(&gateway.token)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::CONFLICT
    );
    assert_eq!(
        client
            .patch(&workspace_url)
            .bearer_auth(&gateway.token)
            .json(&json!({"archived": true}))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::CONFLICT
    );
    let second = client
        .post(&workspaces)
        .bearer_auth(&gateway.token)
        .json(&json!({"name":"Other"}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    for projects in [
        json!([{"id":"alpha","name":"研究","workspaceId":second["id"]}]),
        json!([project, {"id":"other","name":"Shared","workspaceId":id}]),
        json!([project, {"id":"other","name":"Missing"}]),
        json!([project, {"id":"other","name":"Unknown","workspaceId":"missing"}]),
        json!([{"id":"alpha","name":"研究","pendingWorkspaceIds":[]}]),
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
    let removed = client
        .put(format!("http://{}/api/v1/projects", gateway.addr))
        .bearer_auth(&gateway.token)
        .json(&json!({"revision":1,"projects":[],"deleteArchivedIds":["alpha"]}))
        .send()
        .await
        .unwrap();
    assert_eq!(removed.status(), StatusCode::OK);
    let still_present = client
        .get(format!(
            "http://{}/api/v1/acp/workspaces/{}",
            gateway.addr,
            id.as_str().unwrap()
        ))
        .bearer_auth(&gateway.token)
        .send()
        .await
        .unwrap();
    assert_eq!(still_present.status(), StatusCode::OK);
    gateway.stop().await;
}
