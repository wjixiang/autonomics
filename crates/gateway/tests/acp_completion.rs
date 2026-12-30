//! Stateless text generation with a real stdio mock and an isolated gateway.
#![cfg(unix)]

use gateway::testing::start_test_gateway;
use serde_json::json;

#[tokio::test]
async fn independent_text_turns_resolve_defaults_deny_tools_and_leave_no_history() {
    let daemon = start_test_gateway().await;
    let base = format!("http://{}/api/v1", daemon.addr);
    let http = reqwest::Client::new();
    let log = tempfile::NamedTempFile::new().unwrap();
    let script = r#"
        set -e
        pwd >> "$LOG"
        IFS= read -r init
        printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}'
        IFS= read -r setup
        case "$setup" in *'"mcpServers":[]'*) ;; *) exit 1;; esac
        printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"temp"}}'
        IFS= read -r prompt
        case "$prompt" in
            *exit-test*) exit 5;;
            *tool-test*)
                printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"temp","update":{"sessionUpdate":"tool_call","toolCallId":"x","title":"Read"}}}'
                ;;
            *first-turn*second-turn*|*second-turn*first-turn*) exit 2;;
            *first-turn*) reason=end_turn;;
            *second-turn*) reason=max_tokens;;
            *) exit 3;;
        esac
        printf '%s\n' '{"jsonrpc":"2.0","id":42,"method":"session/request_permission","params":{"sessionId":"temp","options":[]}}'
        IFS= read -r reply
        case "$reply" in *'"cancelled"'*) ;; *) exit 4;; esac
        printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"temp","update":{"sessionUpdate":"agent_thought_chunk","content":{"type":"text","text":"private"}}}}'
        for chunk in Draft answer; do
            printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"temp","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"%s"}}}}\n' "$chunk"
        done
        printf '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"%s"}}\n' "$reason"
    "#;
    let mut ids = Vec::new();
    for name in ["Default", "Override"] {
        let h = daemon
            .acp
            .create_harness(
                &serde_json::from_value(json!({
                    "name": name, "command":"sh", "args":["-c", script],
                    "env":{"LOG": log.path()}, "attach_mcp":true, "permission_mode":"auto_allow_all"
                }))
                .unwrap(),
            )
            .await
            .unwrap();
        ids.push(h.id);
    }
    let post = |body| {
        http.post(format!("{base}/acp/complete"))
            .bearer_auth(&daemon.token)
            .json(&body)
    };
    assert_eq!(
        post(json!({"prompt":"ambiguous"}))
            .send()
            .await
            .unwrap()
            .status(),
        400
    );
    http.put(format!("{base}/config/runtime.acp"))
        .bearer_auth(&daemon.token)
        .json(&json!({"default_harness_id":ids[0]}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    for (i, prompt) in ["first-turn", "second-turn"].iter().enumerate() {
        let result = daemon
            .client()
            .acp_complete(&acp::CompletionRequest {
                prompt: prompt.to_string(),
                harness_id: (i == 1).then(|| ids[1].clone()),
            })
            .await
            .unwrap();
        assert_eq!(result.harness_id, ids[i]);
        assert_eq!(result.text, "Draftanswer");
        assert_eq!(result.stop_reason, ["end_turn", "max_tokens"][i]);
    }
    for (body, status) in [
        (json!({"prompt":"   "}), 400),
        (json!({"prompt":"first-turn","harness_id":"missing"}), 404),
        (json!({"prompt":"first-turn","session_id":"temp"}), 422),
        (json!({"prompt":"tool-test"}), 502),
        (json!({"prompt":"exit-test"}), 502),
    ] {
        assert_eq!(post(body).send().await.unwrap().status(), status);
    }
    let dirs = std::fs::read_to_string(log.path()).unwrap();
    let paths: std::collections::HashSet<_> = dirs.lines().collect();
    assert_eq!(paths.len(), 4);
    assert!(
        paths
            .iter()
            .all(|path| !std::path::Path::new(path).exists())
    );
    assert!(daemon.acp.list_sessions().await.unwrap().is_empty());
    // The same isolated runner serves both JSON and streaming side questions.
    let source = daemon
        .acp
        .create_session(
            serde_json::from_value(json!({
                "harness_id": ids[0], "cwd": log.path().parent().unwrap()
            }))
            .unwrap(),
        )
        .await
        .unwrap();
    let ask = |body| {
        http.post(format!("{base}/acp/sessions/{}/btw", source.summary.id))
            .bearer_auth(&daemon.token)
            .json(&body)
    };
    let answer = ask(json!({"question":"first-turn"}))
        .send()
        .await
        .unwrap()
        .json::<serde_json::Value>()
        .await
        .unwrap();
    assert_eq!(answer, json!({"answer":"Draftanswer"}));
    let response = ask(json!({"question":"first-turn", "stream":true}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    assert_eq!(response.headers()["content-type"], "text/event-stream");
    let frames: Vec<serde_json::Value> = response
        .text()
        .await
        .unwrap()
        .lines()
        .filter_map(|line| line.strip_prefix("data:"))
        .map(|data| serde_json::from_str(data).unwrap())
        .collect();
    assert_eq!(
        frames,
        [
            json!({"delta":"Draft"}),
            json!({"delta":"answer"}),
            json!({"done":true})
        ]
    );
    daemon.stop().await;
}
