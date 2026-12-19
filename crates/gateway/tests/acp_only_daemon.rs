#![cfg(unix)]

use std::time::Duration;

use agentik_core::storage::{AgentRecord, AgentStorage};
use gateway::{
    DaemonOptions, GatewayClient, RuntimeConfig, run_daemon, testing::isolate_runtime_paths,
};
use serde_json::json;
use tokio_util::sync::CancellationToken;

#[tokio::test(flavor = "multi_thread")]
async fn daemon_runs_acp_and_serves_the_archive_without_an_internal_runtime() {
    let dir = tempfile::tempdir().unwrap();
    let mut config = RuntimeConfig::default();
    isolate_runtime_paths(
        &mut config,
        dir.path().join("data"),
        dir.path().join("state"),
    );
    let files = config.state_dir.clone();
    let knowledge = config.knowledge_db_path.clone();
    let id = uuid::Uuid::new_v4();
    let name = "/root/archived-conversation";
    let archive = agentik_core::TursoAgentStorage::open(&config.agent_db)
        .await
        .unwrap();
    archive
        .upsert_agent(AgentRecord {
            id,
            name: name.into(),
            config_json: json!({ "preferred_model": "legacy:unknown" }),
            created_at: 1,
            last_active: 1,
        })
        .await
        .unwrap();
    drop(archive);

    let settings = autonomics_config::ConfigStore::open(&config.app_db_path).unwrap();
    settings.save_embedding_settings(json!({ "enabled": false, "base_url": "http://127.0.0.1:11434", "model": "retained", "batch_size": 16, "timeout_secs": 8 }).to_string()).unwrap();
    settings
        .set_field("runtime.display", "collapse_thinking", json!(true))
        .unwrap();
    drop(settings);

    let stop = CancellationToken::new();
    let daemon = tokio::spawn(run_daemon(
        DaemonOptions {
            config,
            addr: "127.0.0.1:0".into(),
            env_token: Some("isolated-daemon-test".into()),
            detach_stdio_on_ready: false,
        },
        stop.clone(),
    ));
    let address = tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            if let Ok(addr) = std::fs::read_to_string(files.join("gateway.addr")) {
                break addr;
            }
            assert!(!daemon.is_finished(), "gateway exited during startup");
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .unwrap();

    let client = GatewayClient::new(&address, Some("isolated-daemon-test")).unwrap();
    assert!(
        client
            .state()
            .await
            .unwrap()
            .display_settings
            .collapse_thinking
    );
    assert_eq!(client.embedding_config().await.unwrap().model, "retained");
    assert_eq!(client.list_contexts(name).await.unwrap().agent_id, id);
    assert_eq!(client.list_storage_agents().await.unwrap()[0].id, id);
    assert!(!knowledge.exists(), "legacy memory must stay closed");

    let http = reqwest::Client::new();
    let base = format!("http://{address}/api/v1");
    let send = |method: reqwest::Method, path: &str| {
        http.request(method, format!("{base}/{path}"))
            .bearer_auth("isolated-daemon-test")
    };
    for (method, path) in [
        (reqwest::Method::GET, "model-config"),
        (reqwest::Method::GET, "config/runtime.oauth"),
        (reqwest::Method::POST, "agents"),
        (reqwest::Method::POST, "selection/rewrite"),
    ] {
        assert_eq!(
            send(method, path).send().await.unwrap().status(),
            reqwest::StatusCode::NOT_FOUND,
            "{path}"
        );
    }
    let snapshot: serde_json::Value = send(reqwest::Method::GET, "state")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(snapshot.get("model_catalog").is_none());
    assert!(snapshot.get("agents").is_none());

    let result: serde_json::Value = send(reqwest::Method::POST, "acp/harnesses")
        .json(&json!({
            "name": "Isolated ACP",
            "preset": "custom",
            "command": "sh",
            "args": ["-c", r#"
                IFS= read -r line
                printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"authMethods":[]}}'
                IFS= read -r line
                printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"isolated-session"}}'
                IFS= read -r line
                printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"isolated-session","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"reply via ACP"}}}}'
                printf '%s\n' '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}'
                cat >/dev/null
            "#],
            "attach_mcp": false,
            "enabled": true,
            "permission_mode": "ask"
        }))
        .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    let created: gateway::acp::SessionDetail = send(reqwest::Method::POST, "acp/sessions")
        .json(&json!({"harness_id": result["id"], "cwd": dir.path(), "attach_mcp": false}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let session = &created.summary.id;
    let (turn, queued) = client.acp_submit_prompt(session, "hello").await.unwrap();
    assert!(!queued);
    let detail =
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let detail = client.acp_session(session).await.unwrap();
                if detail.events.iter().any(|event| {
                    event.kind == "turn_end" && event.turn_id.as_deref() == Some(&turn)
                }) {
                    break detail;
                }
                assert!(
                    detail.summary.last_error.is_none(),
                    "{:?}",
                    detail.summary.last_error
                );
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await
        .unwrap();
    assert!(
        detail
            .events
            .iter()
            .any(|event| event.kind == "assistant_message"
                && event.payload["text"] == "reply via ACP")
    );

    stop.cancel();
    tokio::time::timeout(Duration::from_secs(15), daemon)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
}
