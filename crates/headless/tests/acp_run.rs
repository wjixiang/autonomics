#![cfg(unix)]

use std::time::Duration;

use gateway::{acp, testing::start_mock_gateway};
use headless::{
    acp_runner::{AcpRunConfig, run_acp_with_client},
    processor::{JsonlProcessor, Outcome},
};
use serde_json::Value;
use tokio_util::sync::CancellationToken;

#[tokio::test(flavor = "multi_thread")]
async fn external_acp_turn_preserves_jsonl_and_the_final_message() {
    let daemon = start_mock_gateway("unused built-in reply").await;
    let client = daemon.client();
    let script = r#"
        IFS= read -r line
        printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"authMethods":[]}}'
        IFS= read -r line
        printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"headless","configOptions":[{"id":"model","name":"Model","category":"model","currentValue":"external-demo","options":[{"value":"external-demo","name":"Demo"}]}]}}'
        IFS= read -r line
        printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"headless","update":{"sessionUpdate":"tool_call","toolCallId":"read","title":"Inspect state","kind":"read","status":"completed"}}}'
        printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"headless","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"final external answer"}}}}'
        printf '%s\n' '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}'
        cat >/dev/null
    "#;
    let harness = client
        .acp_create_harness(&acp::HarnessInput {
            name: "Headless fixture".into(),
            preset: Some("custom".into()),
            command: "sh".into(),
            args: vec!["-c".into(), script.into()],
            env: Default::default(),
            env_remove: Vec::new(),
            default_cwd: None,
            auth_method: None,
            permission_mode: acp::PermissionMode::Ask,
            description: None,
            tags: Vec::new(),
            attach_mcp: false,
            mcp_access: acp::McpAccessMode::ReadOnly,
            enabled: true,
        })
        .await
        .unwrap();

    let mut output = Vec::new();
    let mut processor = JsonlProcessor::new(&mut output);
    let (summary, model) = run_acp_with_client(
        client.clone(),
        AcpRunConfig {
            run_id: uuid::Uuid::new_v4(),
            harness: harness.name,
            workspace_id: None,
            title: "External prompt".into(),
            prompt: "hello from the CLI".into(),
            model: None,
            timeout: Some(Duration::from_secs(10)),
            cancel: CancellationToken::new(),
        },
        &mut processor,
    )
    .await
    .unwrap();
    assert_eq!(summary.outcome, Outcome::Completed);
    assert_eq!(
        summary.last_message.as_deref(),
        Some("final external answer")
    );
    assert_eq!(summary.tool_calls, 1);
    assert_eq!(model.as_deref(), Some("external-demo"));
    let events: Vec<Value> = String::from_utf8(output)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(events[0]["type"], "run.started");
    assert_eq!(events[1]["type"], "turn.started");
    assert!(events.iter().any(|item| item["type"] == "item.completed" && item["item"]["tool"] == "Inspect state"));
    assert_eq!(events.last().unwrap()["status"], "completed");
    assert_eq!(events.last().unwrap()["tool_calls"], 1);
    let sessions = client.acp_sessions().await.unwrap();
    assert_eq!(sessions.len(), 1);
    assert!(!sessions[0].live);
    daemon.stop().await;
}
