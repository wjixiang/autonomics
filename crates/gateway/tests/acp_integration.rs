//! Integration tests for the independent ACP harness & session REST + SSE API.

#![cfg(unix)]

use std::time::Duration;

use eventsource_stream::Eventsource;
use futures::StreamExt;
use gateway::testing::{TEST_TIMEOUT, start_test_gateway};
use serde_json::{Value, json};

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn recommends_skills_and_wiki_for_pi_and_antigravity() {
    let daemon = start_test_gateway().await;
    let workdir = tempfile::tempdir().unwrap();
    let skill = daemon
        .acp
        .home_dir()
        .join(".agents/skills/zirconium-calibration");
    std::fs::create_dir_all(&skill).unwrap();
    std::fs::write(
        skill.join("SKILL.md"),
        "---\nname: zirconium-calibration\ndescription: Calibrate zirconium instruments.\n---\n",
    )
    .unwrap();

    let wiki: Value = reqwest::Client::new()
        .post(format!("http://{}/api/v1/wiki/entries", daemon.addr))
        .bearer_auth(&daemon.token)
        .json(&json!({
            "title": "Zirconium calibration protocol",
            "content": "Calibration reference details."
        }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();

    let script = r#"
        IFS= read -r init
        printf '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{"mcpCapabilities":{"http":%s}}}}\n' "$1"
        IFS= read -r new
        printf '%s\n' "$new" > "$ACP_TEST_NEW"
        printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"recommendations"}}'
        IFS= read -r prompt
        printf '%s\n' "$prompt" > "$ACP_TEST_PROMPT"
        printf '%s\n' '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}'
        cat >/dev/null
    "#;
    for (preset, http_mcp) in [("pi", "false"), ("antigravity", "true")] {
        let input = serde_json::from_value(json!({
            "name": preset, "preset": preset, "command": "sh",
            "args": ["-c", script, "fixture", http_mcp],
            "env": {
                "ACP_TEST_NEW": workdir.path().join("new.json"),
                "ACP_TEST_PROMPT": workdir.path().join("prompt.json")
            }
        }))
        .unwrap();
        let harness = daemon.acp.create_harness(&input).await.unwrap();
        let session = daemon
            .acp
            .create_session(
                serde_json::from_value(json!({
                    "harness_id": harness.id, "cwd": workdir.path()
                }))
                .unwrap(),
            )
            .await
            .unwrap();
        let id = &session.summary.id;
        let turn = daemon
            .acp
            .send_prompt_tracked(
                id,
                "Use zirconium-calibration for zirconium calibration.".into(),
            )
            .await
            .unwrap();
        let outcome = tokio::time::timeout(TEST_TIMEOUT, turn.outcome)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            outcome.stop_reason, "end_turn",
            "{preset}: {:?}",
            outcome.error
        );
        let read_request = |file| {
            let bytes = std::fs::read(workdir.path().join(file)).unwrap();
            serde_json::from_slice::<Value>(&bytes).unwrap()
        };
        let new_session = read_request("new.json");
        let servers = new_session["params"]["mcpServers"].as_array().unwrap();
        let prompt = read_request("prompt.json");
        let text = prompt["params"]["prompt"][0]["text"].as_str().unwrap();
        assert!(text.contains("zirconium-calibration/SKILL.md"), "{preset}");
        assert!(text.contains("Zirconium calibration protocol"), "{preset}");
        assert!(!text.contains(wiki["id"].as_str().unwrap()), "{preset}");
        assert!(text.contains("exact title"), "{preset}");
        if preset == "antigravity" {
            assert!(servers.iter().any(|server| {
                server["name"]
                    .as_str()
                    .is_some_and(|name| name.starts_with("scifleet_"))
            }));
            assert!(text.contains("use wiki_get"));
        } else {
            assert!(servers.is_empty());
            assert!(text.contains("available Wiki-reading tool or skill"));
        }
        let events = daemon.acp.get_session(id).await.unwrap().events;
        for (kind, entries, field, value) in [
            (
                "skill_recommendations",
                "skills",
                "name",
                json!("zirconium-calibration"),
            ),
            ("wiki_recommendations", "entries", "id", wiki["id"].clone()),
        ] {
            assert!(
                events.iter().any(|event| event.kind == kind
                    && event.turn_id.as_deref() == Some(turn.turn_id.as_str())
                    && event.payload[entries][0][field] == value),
                "{preset}: missing {kind}"
            );
        }
    }
    daemon.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn acp_independent_rest_and_sse_lifecycle() {
    let daemon = start_test_gateway().await;
    let base = format!("http://{}/api/v1", daemon.addr);
    let http = reqwest::Client::new();
    let auth = format!("Bearer {}", daemon.token);

    // The ACP presets are exposed under /api/v1/acp/presets.
    let presets: Vec<Value> = http
        .get(format!("{base}/acp/presets"))
        .header("Authorization", &auth)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(
        presets.len() >= 35,
        "expected full Orca catalog, got {}",
        presets.len()
    );
    for id in [
        "claude-code",
        "codex",
        "gemini",
        "opencode",
        "grok",
        "cursor",
        "copilot",
        "antigravity",
        "dsh",
        "kimi",
        "qwen-code",
        "kiro",
        "droid",
        "devin",
        "cline",
        "goose",
        "hermes",
        "omp",
        "pi",
        "kilo",
        "codebuddy",
        "qoder-cn",
    ] {
        assert!(presets.iter().any(|p| p["id"] == id), "missing preset {id}");
    }

    // 2b. Host discovery scans all built-in presets cleanly.
    let discovered: Value = http
        .post(format!("{base}/acp/harnesses/discover"))
        .header("Authorization", &auth)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(discovered["scanned"].as_u64().unwrap() >= 35);

    let script = r#"
        echo "acp boot ok" >&2
        IFS= read -r init_line
        printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentInfo":{"name":"gw-mock-acp","title":"GW Mock","version":"2.0"},"agentCapabilities":{"loadSession":false,"mcpCapabilities":{"http":true},"sessionCapabilities":{"close":{}}},"authMethods":[]}}'
        IFS= read -r new_line
        case "$new_line" in *'"method":"session/new"'*'"type":"http"'*'/mcp"'*) ;; *) exit 3;; esac
        printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"gw-ext-1","configOptions":[{"id":"model","name":"Model","category":"model","currentValue":"std","options":[{"value":"std","name":"Standard"},{"value":"pro","name":"Pro"}]}]}}'
        IFS= read -r prompt_line
        case "$prompt_line" in *'ARE suggested Wiki references'*'Zirconium calibration protocol'*'update readme'*) ;; *) exit 6;; esac
        case "$prompt_line" in *'private calibration details'*) exit 7;; esac
        printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"gw-ext-1","update":{"sessionUpdate":"tool_call","toolCallId":"tc-1","title":"Edit README","kind":"edit","status":"in_progress","content":[{"type":"diff","path":"README.md","oldText":"old","newText":"new"}]}}}'
        printf '%s\n' '{"jsonrpc":"2.0","id":"perm-gw","method":"session/request_permission","params":{"sessionId":"gw-ext-1","toolCall":{"toolCallId":"tc-1","title":"Edit README","kind":"execute"},"options":[{"optionId":"yes-once","name":"Allow once","kind":"allow_once"}]}}'
        IFS= read -r perm_reply
        case "$perm_reply" in *'"optionId":"yes-once"'*) ;; *) exit 4;; esac
        printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"gw-ext-1","update":{"sessionUpdate":"tool_call_update","toolCallId":"tc-1","status":"completed"}}}'
        printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"gw-ext-1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Done via ACP."}}}}'
        printf '%s\n' '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}'
        IFS= read -r cfg_line
        printf '%s\n' '{"jsonrpc":"2.0","id":4,"result":{"configOptions":[{"id":"model","name":"Model","category":"model","currentValue":"pro","options":[{"value":"std","name":"Standard"},{"value":"pro","name":"Pro"}]}]}}'
        IFS= read -r close_line
        printf '%s\n' '{"jsonrpc":"2.0","id":5,"result":{}}'
    "#;

    // 3. Draft probe succeeds and captures agentInfo, capabilities, and stderr.
    let probe: Value = http
        .post(format!("{base}/acp/probe"))
        .header("Authorization", &auth)
        .json(&json!({
            "name": "Draft Mock",
            "command": "sh",
            "args": ["-c", script],
            "env": {},
            "env_remove": [],
            "permission_mode": "ask",
            "attach_mcp": true,
            "enabled": true
        }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(probe["ok"], true);
    assert_eq!(probe["agent_info"]["title"], "GW Mock");
    assert_eq!(probe["capabilities"]["mcp_http"], true);

    // 4. Create harness + session.
    let harness: Value = http
        .post(format!("{base}/acp/harnesses"))
        .header("Authorization", &auth)
        .json(&json!({
            "name": "Mock GW Harness",
            "preset": "custom",
            "command": "sh",
            "args": ["-c", script],
            "env": {},
            "env_remove": [],
            "permission_mode": "ask",
            "attach_mcp": true,
            "enabled": true
        }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(harness["mcp_access"], "curate");
    let harness_id = harness["id"].as_str().unwrap().to_string();

    let workdir = tempfile::tempdir().unwrap();
    let session: Value = http
        .post(format!("{base}/acp/sessions"))
        .header("Authorization", &auth)
        .json(&json!({
            "harness_id": harness_id,
            "title": "Integration ACP Run",
            "cwd": workdir.path().display().to_string(),
            "permission_mode": "ask",
            "attach_mcp": true
        }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(session["mcp_access"], "curate");
    let session_id = session["id"].as_str().unwrap().to_string();

    // 5. Connect to gateway SSE stream and verify `event: acp` frames arrive.
    let sse_resp = http
        .get(format!("{base}/events"))
        .header("Authorization", &auth)
        .header("Accept", "text/event-stream")
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    let mut sse = sse_resp.bytes_stream().eventsource();

    let reference: Value = http
        .post(format!("{base}/wiki/entries"))
        .header("Authorization", &auth)
        .json(&json!({
            "title": "Zirconium calibration protocol",
            "content": "private calibration details"
        }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();

    // 6. Send prompt -> await permission_requested over SSE -> approve -> await turn_finished.
    let accepted = http
        .post(format!("{base}/acp/sessions/{session_id}/prompt"))
        .header("Authorization", &auth)
        .json(
            &json!({ "text": "For zirconium calibration, update readme", "attachments": [{
            "name": "capture.png", "mime_type": "image/png", "data": "aGVsbG8="
        }] }),
        )
        .send()
        .await
        .unwrap();
    assert_eq!(accepted.status(), reqwest::StatusCode::ACCEPTED);

    let req_id = tokio::time::timeout(TEST_TIMEOUT, async {
        while let Some(Ok(ev)) = sse.next().await {
            if ev.event == "acp" {
                let data: Value = serde_json::from_str(&ev.data).unwrap();
                if data["kind"] == "permission_requested" && data["session_id"] == session_id {
                    return data["permission"]["request_id"]
                        .as_str()
                        .unwrap()
                        .to_string();
                }
            }
        }
        panic!("SSE ended before permission_requested");
    })
    .await
    .unwrap();

    let token = daemon
        .acp
        .relay()
        .grants
        .token_of(&session_id)
        .await
        .unwrap();
    let result: Value = http
        .post(format!(
            "http://{}/mcp-relay/builtin/scifleet-research/mcp",
            daemon.addr
        ))
        .bearer_auth(token)
        .json(
            &json!({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {
                "name": "wiki_get", "arguments": {"title": "Zirconium calibration protocol"}
            }}),
        )
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(result["result"]["isError"], false, "{result}");

    http.post(format!(
        "{base}/acp/sessions/{session_id}/permissions/{req_id}"
    ))
    .header("Authorization", &auth)
    .json(&json!({ "outcome": "selected", "option_id": "yes-once" }))
    .send()
    .await
    .unwrap()
    .error_for_status()
    .unwrap();

    let stop_reason = tokio::time::timeout(TEST_TIMEOUT, async {
        while let Some(Ok(ev)) = sse.next().await {
            if ev.event == "acp" {
                let data: Value = serde_json::from_str(&ev.data).unwrap();
                if data["kind"] == "turn_finished" && data["session_id"] == session_id {
                    assert!(data["error"].is_null(), "turn error: {data}");
                    return data["stop_reason"].as_str().unwrap().to_string();
                }
            }
        }
        panic!("SSE ended before turn_finished");
    })
    .await
    .unwrap();
    assert_eq!(stop_reason, "end_turn");

    // 7. Live config option switch via PUT /acp/sessions/{id}/config.
    let updated_opts: Value = http
        .put(format!("{base}/acp/sessions/{session_id}/config"))
        .header("Authorization", &auth)
        .json(&json!({ "config_id": "model", "value": "pro" }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(updated_opts[0]["current_value"], "pro");

    // 8. Hydrated session detail confirms MCP attached, persisted diff & answer.
    let detail: Value = http
        .get(format!("{base}/acp/sessions/{session_id}"))
        .header("Authorization", &auth)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(detail["mcp_attached"], true);
    assert_eq!(detail["live"], true);
    assert!(
        detail["events"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["kind"] == "assistant_message" && e["payload"]["text"] == "Done via ACP.")
    );

    let wiki_snapshots: Vec<_> = detail["events"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|event| event["kind"] == "wiki_recommendations")
        .collect();
    assert_eq!(wiki_snapshots.len(), 2);
    assert_eq!(
        wiki_snapshots[0]["payload"]["entries"][0]["id"],
        reference["id"]
    );
    assert_eq!(wiki_snapshots[0]["payload"]["entries"][0]["read"], false);
    assert_eq!(wiki_snapshots[1]["payload"]["entries"][0]["read"], true);
    assert_eq!(wiki_snapshots[0]["turn_id"], wiki_snapshots[1]["turn_id"]);

    let event = detail["events"]
        .as_array()
        .unwrap()
        .iter()
        .find(|event| event["kind"] == "user_prompt")
        .unwrap();
    assert_eq!(event["payload"]["attachments"][0], "capture.png");
    let seq = event["seq"].as_i64().unwrap();
    let image = http
        .get(format!(
            "{base}/acp/sessions/{session_id}/events/{seq}/images/0"
        ))
        .header("Authorization", &auth)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    assert_eq!(image.headers()[reqwest::header::CONTENT_TYPE], "image/png");
    assert_eq!(&image.bytes().await.unwrap()[..], b"hello");

    // 8b. Wiki `acp` cell referencing this session hydrates immediately on save,
    // is searchable via BM25, and syncs live when the ACP session title changes.
    let wiki_entry: Value = http
        .post(format!("{base}/wiki/entries"))
        .header("Authorization", &auth)
        .json(&json!({ "title": "ACP Canvas Note", "content": "" }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let entry_id = wiki_entry["id"].as_str().unwrap();
    let entry_doc: Value = http
        .get(format!("{base}/wiki/entries/{entry_id}/cells"))
        .header("Authorization", &auth)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let entry_mtime = entry_doc["mtime"].as_i64().unwrap();

    let saved_cells: Value = http
        .put(format!("{base}/wiki/entries/{entry_id}/cells"))
        .header("Authorization", &auth)
        .json(&json!({
            "mtime": entry_mtime,
            "cells": [
                { "kind": "acp", "body": { "session_id": session_id } }
            ]
        }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let acp_cell = &saved_cells["cells"][0];
    assert_eq!(acp_cell["kind"], "acp");
    assert_eq!(acp_cell["body"]["session_id"], session_id);
    assert_eq!(acp_cell["body"]["harness_id"], harness_id);
    assert!(
        acp_cell["body"]["transcript"]
            .as_str()
            .unwrap_or_default()
            .contains("Done via ACP."),
        "expected hydrated ACP transcript, got {acp_cell}"
    );

    let search_hits: Value = http
        .get(format!("{base}/wiki/search?q=Done"))
        .header("Authorization", &auth)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(
        search_hits["results"]
            .as_array()
            .unwrap()
            .iter()
            .any(|hit| hit["entry_id"] == entry_id),
        "expected ACP cell transcript to be indexed in wiki search: {search_hits}"
    );

    // Renaming the ACP session propagates asynchronously into the wiki `acp` cell.
    let renamed: Value = http
        .patch(format!("{base}/acp/sessions/{session_id}"))
        .header("Authorization", &auth)
        .json(&json!({ "title": "Renamed ACP Session" }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(renamed["title"], "Renamed ACP Session");

    let synced = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let doc: Value = http
                .get(format!("{base}/wiki/entries/{entry_id}/cells"))
                .header("Authorization", &auth)
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap()
                .json()
                .await
                .unwrap();
            if doc["cells"][0]["body"]["title"] == "Renamed ACP Session" {
                break doc;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("timed out waiting for wiki acp cell sync");
    assert_eq!(synced["cells"][0]["body"]["title"], "Renamed ACP Session");

    // 9. Graceful stop & delete.
    let stopped: Value = http
        .post(format!("{base}/acp/sessions/{session_id}/stop"))
        .header("Authorization", &auth)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(stopped["status"], "stopped");
    assert_eq!(stopped["live"], false);

    let del_sess = http
        .delete(format!("{base}/acp/sessions/{session_id}"))
        .header("Authorization", &auth)
        .send()
        .await
        .unwrap();
    assert_eq!(del_sess.status(), reqwest::StatusCode::NO_CONTENT);

    let del_harness = http
        .delete(format!("{base}/acp/harnesses/{harness_id}"))
        .header("Authorization", &auth)
        .send()
        .await
        .unwrap();
    assert_eq!(del_harness.status(), reqwest::StatusCode::NO_CONTENT);

    tokio::time::timeout(Duration::from_secs(10), daemon.stop())
        .await
        .unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn research_info_mcp_endpoint_defaults_to_curate() {
    let daemon = start_test_gateway().await;
    let base = format!("http://{}/api/v1", daemon.addr);
    let mcp_url = format!("http://{}/mcp", daemon.addr);
    let http = reqwest::Client::new();
    let auth = format!("Bearer {}", daemon.token);

    // 1. Unauthenticated access to /mcp is rejected.
    let unauth = http
        .post(&mcp_url)
        .json(&json!({ "jsonrpc": "2.0", "id": 1, "method": "ping" }))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth.status(), reqwest::StatusCode::UNAUTHORIZED);

    // 2. initialize negotiates protocolVersion and issues Mcp-Session-Id.
    let init_resp = http
        .post(&mcp_url)
        .header("Authorization", &auth)
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-03-26",
                "capabilities": {},
                "clientInfo": { "name": "test-harness", "version": "1.0" }
            }
        }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    let mcp_sid = init_resp
        .headers()
        .get("mcp-session-id")
        .expect("expected Mcp-Session-Id header")
        .to_str()
        .unwrap()
        .to_string();
    let init_body: Value = init_resp.json().await.unwrap();
    assert_eq!(init_body["result"]["protocolVersion"], "2025-03-26");
    assert_eq!(
        init_body["result"]["serverInfo"]["name"],
        "scifleet-research-mcp"
    );

    // 3. notifications/initialized returns 202 Accepted.
    let notif = http
        .post(&mcp_url)
        .header("Authorization", &auth)
        .header("Mcp-Session-Id", &mcp_sid)
        .json(&json!({
            "jsonrpc": "2.0",
            "method": "notifications/initialized"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(notif.status(), reqwest::StatusCode::ACCEPTED);

    // 4. The default curate tier exposes Wiki and Bibliography curation,
    //    and strictly excludes destructive / orchestration tools.
    let tools_body: Value = http
        .post(&mcp_url)
        .header("Authorization", &auth)
        .header("Mcp-Session-Id", &mcp_sid)
        .json(&json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let tool_names: Vec<&str> = tools_body["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    for expected in [
        "wiki_search",
        "wiki_get",
        "wiki_preview_canvas",
        "wiki_list",
        "wiki_attach_artifact",
        "wiki_create",
        "wiki_edit",
        "literature_import",
        "bib_search_library",
        "bib_get_article",
        "bib_resolve_citekeys",
    ] {
        assert!(
            tool_names.contains(&expected),
            "MCP missing expected info-layer tool `{expected}`: {tool_names:?}"
        );
    }
    // External database search keeps its read-only annotation in curate mode.
    let literature_search_tool = tools_body["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["name"] == "literature_search")
        .expect("literature_search listed in curate mode");
    assert_eq!(
        literature_search_tool["annotations"]["readOnlyHint"], true,
        "literature_search must not look like a write tool"
    );
    assert_eq!(
        literature_search_tool["annotations"]["openWorldHint"], true,
        "literature_search reaches external databases"
    );
    for forbidden in [
        "wiki_purge",
        "bib_empty_trash",
        "acp_dispatch",
        "spawn_agent",
    ] {
        assert!(
            !tool_names.contains(&forbidden),
            "MCP must not expose `{forbidden}`: {tool_names:?}"
        );
    }

    // 5. Seed a Wiki entry and a VFS file, then verify tools/call and resources/*.
    let created_entry: Value = http
        .post(format!("{base}/wiki/entries"))
        .header("Authorization", &auth)
        .json(&json!({
            "title": "MCP Research Index",
            "content": "Primary cohort notes for Mendelian randomization."
        }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let entry_id = created_entry["id"].as_str().unwrap().to_string();

    let search_call: Value = http
        .post(&mcp_url)
        .header("Authorization", &auth)
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {
                "name": "wiki_search",
                "arguments": { "query": "Mendelian" }
            }
        }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(search_call["result"]["isError"], false);
    assert!(
        search_call["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("MCP Research Index")
    );

    let artifact_call: Value = http
        .post(&mcp_url)
        .header("Authorization", &auth)
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": {
                "name": "wiki_attach_artifact",
                "arguments": {
                    "entry_id": entry_id,
                    "kind": "file",
                    "label": "forest_plot.svg",
                    "uri": "local://workspaces/mr/forest_plot.svg",
                    "run_id": "acp:sess-1:turn-1"
                }
            }
        }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        artifact_call["result"]["isError"], false,
        "artifact call failed: {artifact_call}"
    );
    assert!(
        artifact_call["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("artifact_id")
    );

    // VFS resources/* endpoints are retired; MCP serves Wiki & Bib tools only.
    let res_list: Value = http
        .post(&mcp_url)
        .header("Authorization", &auth)
        .json(&json!({ "jsonrpc": "2.0", "id": 5, "method": "resources/list" }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(res_list["error"]["code"], -32601);

    // 6. Streamable HTTP GET (no unsolicited SSE) returns 405; DELETE returns 204.
    let get_resp = http
        .get(&mcp_url)
        .header("Authorization", &auth)
        .send()
        .await
        .unwrap();
    assert_eq!(get_resp.status(), reqwest::StatusCode::METHOD_NOT_ALLOWED);
    let del_resp = http
        .delete(&mcp_url)
        .header("Authorization", &auth)
        .send()
        .await
        .unwrap();
    assert_eq!(del_resp.status(), reqwest::StatusCode::NO_CONTENT);

    tokio::time::timeout(Duration::from_secs(10), daemon.stop())
        .await
        .unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn mcp_write_tiers_annotations_and_per_session_relay_policy() {
    let daemon = start_test_gateway().await;
    let base = format!("http://{}/api/v1", daemon.addr);
    let mcp_url = format!("http://{}/mcp", daemon.addr);
    let relay_url = format!(
        "http://{}/mcp-relay/builtin/scifleet-research/mcp",
        daemon.addr
    );
    let http = reqwest::Client::new();
    let auth = format!("Bearer {}", daemon.token);

    let mcp_call = |url: String, bearer: String, body: Value| {
        let http = http.clone();
        async move {
            http.post(&url)
                .header("Authorization", bearer)
                .json(&body)
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap()
                .json::<Value>()
                .await
                .unwrap()
        }
    };

    // 1. Explicit read_only mode preserves annotations and rejects writes.
    let put_read_only = http
        .put(format!("{base}/config/runtime.mcp"))
        .header("Authorization", &auth)
        .json(&json!({ "access_mode": "read_only" }))
        .send()
        .await
        .unwrap();
    assert_eq!(put_read_only.status(), reqwest::StatusCode::OK);
    let list_ro = mcp_call(
        mcp_url.clone(),
        auth.clone(),
        json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" }),
    )
    .await;
    let ro_tools = list_ro["result"]["tools"].as_array().unwrap();
    let usage_tool = ro_tools
        .iter()
        .find(|tool| tool["name"] == "acp_get_usage")
        .expect("account usage tool listed in read-only mode");
    assert_eq!(usage_tool["annotations"]["readOnlyHint"], true);
    assert_eq!(usage_tool["annotations"]["openWorldHint"], false);

    let usage_call = json!({
        "jsonrpc": "2.0", "id": 2, "method": "tools/call",
        "params": { "name": "acp_get_usage", "arguments": {} }
    });
    let usage = mcp_call(mcp_url.clone(), auth.clone(), usage_call.clone()).await;
    assert_eq!(usage["result"]["isError"], false, "{usage}");
    let snapshot: Value =
        serde_json::from_str(usage["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert!(snapshot["providers"].is_object());
    assert!(snapshot["refreshing"].is_boolean());
    assert!(snapshot.get("credentials").is_none());
    assert!(snapshot.get("preferences").is_none());

    for name in ["acp_list_harnesses", "acp_list_sessions", "acp_get_session"] {
        assert!(ro_tools.iter().any(|tool| tool["name"] == name), "{name}");
    }
    for name in ["acp_dispatch", "acp_control_session"] {
        assert!(!ro_tools.iter().any(|tool| tool["name"] == name), "{name}");
        let denied = mcp_call(
            mcp_url.clone(),
            auth.clone(),
            json!({
                "jsonrpc": "2.0", "id": 1, "method": "tools/call",
                "params": { "name": name }
            }),
        )
        .await;
        assert_eq!(denied["result"]["isError"], true, "{denied}");
        assert!(
            denied["result"]["content"][0]["text"]
                .as_str()
                .unwrap()
                .contains("access_mode = full")
        );
    }
    let wiki_search_tool = ro_tools
        .iter()
        .find(|t| t["name"] == "wiki_search")
        .expect("wiki_search present");
    assert_eq!(wiki_search_tool["annotations"]["readOnlyHint"], true);
    assert_eq!(wiki_search_tool["annotations"]["destructiveHint"], false);
    let attach_artifact_tool = ro_tools
        .iter()
        .find(|t| t["name"] == "wiki_attach_artifact")
        .expect("wiki_attach_artifact present");
    assert_eq!(attach_artifact_tool["annotations"]["readOnlyHint"], false);

    let denied_create = mcp_call(
        mcp_url.clone(),
        auth.clone(),
        json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {
                "name": "wiki_create",
                "arguments": { "title": "Blocked in RO", "content": "nope" }
            }
        }),
    )
    .await;
    assert_eq!(denied_create["result"]["isError"], true);
    assert!(
        denied_create["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("curate")
    );

    // 2. Live switch runtime.mcp -> curate (no restart).
    let put_curate = http
        .put(format!("{base}/config/runtime.mcp"))
        .header("Authorization", &auth)
        .json(&json!({ "access_mode": "curate" }))
        .send()
        .await
        .unwrap();
    assert_eq!(put_curate.status(), reqwest::StatusCode::OK);

    let list_curate = mcp_call(
        mcp_url.clone(),
        auth.clone(),
        json!({ "jsonrpc": "2.0", "id": 3, "method": "tools/list" }),
    )
    .await;
    let curate_tools = list_curate["result"]["tools"].as_array().unwrap();
    let curate_names: Vec<&str> = curate_tools
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    for expected in [
        "wiki_create",
        "wiki_edit",
        "wiki_patch",
        "wiki_delete",
        "wiki_restore",
        "bib_create_collection",
        "bib_manage_collection",
        "bib_delete",
        "bib_export",
        "literature_search",
        "literature_import",
        "literature_import_manual",
    ] {
        assert!(
            curate_names.contains(&expected),
            "curate mode missing `{expected}`: {curate_names:?}"
        );
    }
    for forbidden in ["wiki_purge", "wiki_detach", "bib_empty_trash"] {
        assert!(
            !curate_names.contains(&forbidden),
            "curate mode must hide `{forbidden}`"
        );
    }
    let wiki_delete_meta = curate_tools
        .iter()
        .find(|t| t["name"] == "wiki_delete")
        .unwrap();
    assert_eq!(wiki_delete_meta["annotations"]["readOnlyHint"], false);
    assert_eq!(wiki_delete_meta["annotations"]["destructiveHint"], true);

    // 2a. Wiki create + soft-delete succeed; wiki_purge is blocked in curate mode.
    let created = mcp_call(
        mcp_url.clone(),
        auth.clone(),
        json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": {
                "name": "wiki_create",
                "arguments": {
                    "title": "Curated MCP Note",
                    "content": "Initial curated observation."
                }
            }
        }),
    )
    .await;
    assert_eq!(created["result"]["isError"], false, "{created}");
    let created_json: Value =
        serde_json::from_str(created["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    let created_id = created_json["id"].as_str().unwrap().to_string();

    let blocked_purge = mcp_call(
        mcp_url.clone(),
        auth.clone(),
        json!({
            "jsonrpc": "2.0",
            "id": 5,
            "method": "tools/call",
            "params": {
                "name": "wiki_purge",
                "arguments": { "id": created_id }
            }
        }),
    )
    .await;
    assert_eq!(blocked_purge["result"]["isError"], true);
    assert!(
        blocked_purge["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("full")
    );

    // 2b. Bib collection create + trash succeed; erase is blocked in curate mode.
    let col_created = mcp_call(
        mcp_url.clone(),
        auth.clone(),
        json!({
            "jsonrpc": "2.0",
            "id": 6,
            "method": "tools/call",
            "params": {
                "name": "bib_create_collection",
                "arguments": { "name": "MCP Curated Papers" }
            }
        }),
    )
    .await;
    assert_eq!(col_created["result"]["isError"], false, "{col_created}");
    let col_json: Value = serde_json::from_str(
        col_created["result"]["content"][0]["text"]
            .as_str()
            .unwrap(),
    )
    .unwrap();
    let col_id = col_json["collection_id"].as_str().unwrap().to_string();

    let trashed = mcp_call(
        mcp_url.clone(),
        auth.clone(),
        json!({
            "jsonrpc": "2.0",
            "id": 7,
            "method": "tools/call",
            "params": {
                "name": "bib_manage_collection",
                "arguments": { "collection_id": col_id, "action": "trash" }
            }
        }),
    )
    .await;
    assert_eq!(trashed["result"]["isError"], false, "{trashed}");

    let blocked_erase = mcp_call(
        mcp_url.clone(),
        auth.clone(),
        json!({
            "jsonrpc": "2.0",
            "id": 8,
            "method": "tools/call",
            "params": {
                "name": "bib_manage_collection",
                "arguments": { "collection_id": col_id, "action": "erase" }
            }
        }),
    )
    .await;
    assert_eq!(blocked_erase["result"]["isError"], true);
    assert!(
        blocked_erase["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("full")
    );

    // 2c. bib_export works inline over MCP and blocks VFS output_path writes.
    let inline_export = mcp_call(
        mcp_url.clone(),
        auth.clone(),
        json!({
            "jsonrpc": "2.0",
            "id": 9,
            "method": "tools/call",
            "params": {
                "name": "bib_export",
                "arguments": { "format": "bibtex" }
            }
        }),
    )
    .await;
    assert_eq!(inline_export["result"]["isError"], false, "{inline_export}");
    let blocked_vfs_export = mcp_call(
        mcp_url.clone(),
        auth.clone(),
        json!({
            "jsonrpc": "2.0",
            "id": 10,
            "method": "tools/call",
            "params": {
                "name": "bib_export",
                "arguments": { "output_path": "/escape.bib" }
            }
        }),
    )
    .await;
    assert_eq!(blocked_vfs_export["result"]["isError"], true);

    // 3. Domain toggle: disable Wiki writes while keeping Bib writes enabled.
    http.put(format!("{base}/config/runtime.mcp"))
        .header("Authorization", &auth)
        .json(&json!({ "enable_wiki_write": false }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    let wiki_disabled_call = mcp_call(
        mcp_url.clone(),
        auth.clone(),
        json!({
            "jsonrpc": "2.0",
            "id": 11,
            "method": "tools/call",
            "params": {
                "name": "wiki_create",
                "arguments": { "title": "Should Fail", "content": "x" }
            }
        }),
    )
    .await;
    assert_eq!(wiki_disabled_call["result"]["isError"], true);

    // 4. Full mode unlocks permanent cleanup (wiki_purge & collection erase).
    http.put(format!("{base}/config/runtime.mcp"))
        .header("Authorization", &auth)
        .json(&json!({ "access_mode": "full", "enable_wiki_write": true }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    let list_full = mcp_call(
        mcp_url.clone(),
        auth.clone(),
        json!({ "jsonrpc": "2.0", "id": 12, "method": "tools/list" }),
    )
    .await;
    let full_tools = list_full["result"]["tools"].as_array().unwrap();
    for name in ["acp_dispatch", "acp_control_session"] {
        assert!(full_tools.iter().any(|tool| tool["name"] == name), "{name}");
    }

    let erased = mcp_call(
        mcp_url.clone(),
        auth.clone(),
        json!({
            "jsonrpc": "2.0",
            "id": 12,
            "method": "tools/call",
            "params": {
                "name": "bib_manage_collection",
                "arguments": { "collection_id": col_id, "action": "erase" }
            }
        }),
    )
    .await;
    assert_eq!(erased["result"]["isError"], false, "{erased}");

    let purged = mcp_call(
        mcp_url.clone(),
        auth.clone(),
        json!({
            "jsonrpc": "2.0",
            "id": 13,
            "method": "tools/call",
            "params": {
                "name": "wiki_purge",
                "arguments": { "id": created_id }
            }
        }),
    )
    .await;
    assert_eq!(purged["result"]["isError"], false, "{purged}");

    // New sessions inherit the live MCP default unless they specify a tier.
    http.put(format!("{base}/config/runtime.mcp"))
        .header("Authorization", &auth)
        .json(&json!({ "access_mode": "curate" }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();

    let harness: Value = http
        .post(format!("{base}/acp/harnesses"))
        .header("Authorization", &auth)
        .json(&json!({
            "name": "MCP Policy Harness",
            "command": "sh",
            "args": ["-c", "cat"],
            "attach_mcp": true,
            "mcp_access": "read_only"
        }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let harness_id = harness["id"].as_str().unwrap();

    let workspace: Value = http
        .post(format!("{base}/acp/workspaces"))
        .header("Authorization", &auth)
        .json(&json!({
            "name": "MCP Policy Workspace",
            "mcp_access": "read_only"
        }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(workspace.get("mcp_access").is_none());
    let workspace_id = workspace["id"].as_str().unwrap();

    let sess_ro: Value = http
        .post(format!("{base}/acp/sessions"))
        .header("Authorization", &auth)
        .json(&json!({
            "harness_id": harness_id,
            "workspace_id": workspace_id,
            "title": "RO Session",
            "attach_mcp": true,
            "mcp_access": "read_only",
            "auto_start": false
        }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(sess_ro["mcp_access"], "read_only");
    let sess_ro_id = sess_ro["id"].as_str().unwrap().to_string();

    let sess_curate: Value = http
        .post(format!("{base}/acp/sessions"))
        .header("Authorization", &auth)
        .json(&json!({
            "harness_id": harness_id,
            "workspace_id": workspace_id,
            "title": "Curate Session",
            "attach_mcp": true,
            "auto_start": false
        }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(sess_curate["mcp_access"], "curate");
    let sess_curate_id = sess_curate["id"].as_str().unwrap().to_string();

    // The relay continues to enforce the tiers saved on these sessions.
    http.put(format!("{base}/config/runtime.mcp"))
        .header("Authorization", &auth)
        .json(&json!({ "access_mode": "read_only" }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();

    let target = std::collections::BTreeSet::from([acp::mcp::relay::RelayTarget::Builtin(
        acp::mcp::relay::BUILTIN_RESEARCH.to_string(),
    )]);
    let tok_ro = daemon
        .acp
        .relay()
        .grants
        .grant(&sess_ro_id, target.clone())
        .await
        .unwrap();
    let tok_curate = daemon
        .acp
        .relay()
        .grants
        .grant(&sess_curate_id, target)
        .await
        .unwrap();

    let relay_list = mcp_call(
        relay_url.clone(),
        format!("Bearer {tok_curate}"),
        json!({ "jsonrpc": "2.0", "id": 19, "method": "tools/list" }),
    )
    .await;
    assert!(
        relay_list["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .all(|tool| { !tool["name"].as_str().unwrap().starts_with("acp_") })
    );
    let relay_usage = mcp_call(relay_url.clone(), format!("Bearer {tok_ro}"), usage_call).await;
    assert_eq!(relay_usage["result"]["isError"], true, "{relay_usage}");

    // RO session cannot call wiki_create via relay.
    let ro_create = mcp_call(
        relay_url.clone(),
        format!("Bearer {tok_ro}"),
        json!({
            "jsonrpc": "2.0",
            "id": 20,
            "method": "tools/call",
            "params": {
                "name": "wiki_create",
                "arguments": { "title": "RO Relay Attempt", "content": "nope" }
            }
        }),
    )
    .await;
    assert_eq!(ro_create["result"]["isError"], true);

    // Curate session CAN call wiki_create via relay even while direct /mcp is read_only.
    let curate_create = mcp_call(
        relay_url.clone(),
        format!("Bearer {tok_curate}"),
        json!({
            "jsonrpc": "2.0",
            "id": 21,
            "method": "tools/call",
            "params": {
                "name": "wiki_create",
                "arguments": { "title": "Curate Relay Note", "content": "allowed" }
            }
        }),
    )
    .await;
    assert_eq!(curate_create["result"]["isError"], false, "{curate_create}");

    // Upgrading RO session via PATCH immediately grants curate access on the relay.
    http.patch(format!("{base}/acp/sessions/{sess_ro_id}"))
        .header("Authorization", &auth)
        .json(&json!({ "mcp_access": "curate" }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    let upgraded_create = mcp_call(
        relay_url.clone(),
        format!("Bearer {tok_ro}"),
        json!({
            "jsonrpc": "2.0",
            "id": 22,
            "method": "tools/call",
            "params": {
                "name": "wiki_create",
                "arguments": { "title": "Upgraded Relay Note", "content": "now allowed" }
            }
        }),
    )
    .await;
    assert_eq!(
        upgraded_create["result"]["isError"], false,
        "{upgraded_create}"
    );

    tokio::time::timeout(Duration::from_secs(10), daemon.stop())
        .await
        .unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn mcp_acp_dispatch_packs_context_and_controls_session() {
    let daemon = start_test_gateway().await;
    let base = format!("http://{}/api/v1", daemon.addr);
    let http = reqwest::Client::new();
    let auth = format!("Bearer {}", daemon.token);

    // 1. Seed a Wiki entry with an anchor cell, a VFS file, and a local Bib article.
    let entry: Value = http
        .post(format!("{base}/wiki/entries"))
        .header("Authorization", &auth)
        .json(&json!({
            "title": "Competing Hypotheses Canvas",
            "content": "Hypothesis A: effect driven by disease state rather than batch."
        }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let entry_id = entry["id"].as_str().unwrap().to_string();
    let initial_doc: Value = http
        .get(format!("{base}/wiki/entries/{entry_id}/cells"))
        .header("Authorization", &auth)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let initial_mtime = initial_doc["mtime"].as_i64().unwrap();
    let saved_doc: Value = http
        .put(format!("{base}/wiki/entries/{entry_id}/cells"))
        .header("Authorization", &auth)
        .json(&json!({
            "mtime": initial_mtime,
            "cells": [
                {
                    "kind": "md",
                    "body": "Hypothesis A: effect driven by disease state rather than batch."
                }
            ]
        }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let anchor_cell_id = saved_doc["cells"][0]["id"].as_str().unwrap().to_string();
    assert!(!anchor_cell_id.is_empty());

    daemon
        .infra
        .workspace
        .write_bytes("cohort_a.tsv", b"donor\tbatch\nD1\tB1\n".to_vec())
        .await
        .unwrap();

    let mut article =
        bib_types::Article::new("art-cohort-1", "Independent Cohort Validation Study");
    article.year = Some(2025);
    article.journal = Some("Nature Genetics".into());
    daemon.infra.bib.bib.upsert_article(&article).await.unwrap();
    let citekey = daemon
        .infra
        .bib
        .bib
        .get_article("art-cohort-1")
        .await
        .unwrap()
        .unwrap()
        .citekey
        .expect("saved article should receive a citekey");

    // 2. Register a mock external ACP harness that validates the packed Research
    //    Context header (Wiki summary, Bib citekey, VFS path, MCP hint) on turn 1
    //    and handles a follow-up turn 2.
    let script = r#"
        IFS= read -r init_line
        printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentInfo":{"name":"ctx-mock","title":"Context Mock","version":"1.0"},"agentCapabilities":{"mcpCapabilities":{"http":true},"sessionCapabilities":{"close":{}}},"authMethods":[]}}'
        IFS= read -r new_line
        printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"ext-ctx-1"}}'
        IFS= read -r prompt_1
        case "$prompt_1" in
            *'SciFleet Research Context'*'Competing Hypotheses Canvas'*'Independent Cohort Validation Study'*'cohort_a.tsv'*'wiki_attach_artifact'*)
                ;;
            *)
                exit 7
                ;;
        esac
        printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"ext-ctx-1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Verified cohort independence."}}}}'
        printf '%s\n' '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}'
        IFS= read -r prompt_2
        printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"ext-ctx-1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Follow-up sensitivity check passed."}}}}'
        printf '%s\n' '{"jsonrpc":"2.0","id":4,"result":{"stopReason":"end_turn"}}'
        IFS= read -r close_line
        printf '%s\n' '{"jsonrpc":"2.0","id":5,"result":{}}'
    "#;

    http.post(format!("{base}/acp/harnesses"))
        .header("Authorization", &auth)
        .json(&json!({
            "name": "Context Mock Harness",
            "preset": "codex",
            "command": "sh",
            "args": ["-c", script],
            "env": {},
            "env_remove": [],
            "permission_mode": "auto_allow_workspace",
            "attach_mcp": true,
            "enabled": true
        }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();

    http.put(format!("{base}/config/runtime.mcp"))
        .header("Authorization", &auth)
        .json(&json!({ "access_mode": "full" }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();

    let mcp_call = |name: &'static str, arguments: Value| {
        let http = &http;
        let auth = &auth;
        let url = format!("http://{}/mcp", daemon.addr);
        async move {
            let response: Value = http
                .post(url)
                .header("Authorization", auth)
                .timeout(TEST_TIMEOUT)
                .json(&json!({
                    "jsonrpc": "2.0", "id": 1, "method": "tools/call",
                    "params": { "name": name, "arguments": arguments }
                }))
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap()
                .json()
                .await
                .unwrap();
            assert_eq!(response["result"]["isError"], false, "{response}");
            serde_json::from_str::<Value>(
                response["result"]["content"][0]["text"].as_str().unwrap(),
            )
            .unwrap()
        }
    };

    let turn1 = mcp_call(
        "acp_dispatch",
        json!({
            "harness": "Context Mock Harness",
            "title": "Batch vs Disease check",
            "wiki_entry_id": entry_id,
            "near_cell_id": anchor_cell_id,
            "edge_label": "verifies",
            "context_refs": {
                "wiki_entries": ["Competing Hypotheses Canvas"],
                "bib_citekeys": [citekey],
                "file_paths": ["cohort_a.tsv"]
            },
            "task": "Verify whether batch confounds disease status."
        }),
    )
    .await;
    let session_id = turn1["session_id"].as_str().unwrap().to_string();
    assert_eq!(turn1["assistant_text"], "Verified cohort independence.");
    assert_eq!(turn1["mcp_attached"], true);
    assert_eq!(turn1["context_packed"]["mcp_hint_included"], true);
    assert_eq!(
        turn1["context_packed"]["bib_citekeys_packed"],
        json!([citekey])
    );
    assert_eq!(
        turn1["context_packed"]["file_paths_packed"],
        json!(["cohort_a.tsv"])
    );
    assert_eq!(turn1["wiki_attach"]["already_attached"], false);
    let acp_cell_id = turn1["wiki_attach"]["cell_id"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(turn1["wiki_attach"]["edge_id"].as_str().is_some());

    // 4. Verify the Wiki 2D canvas now holds the live `acp` cell, the labeled edge
    //    from anchor_cell_id, and the auto-synced transcript!
    let synced_doc = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let doc: Value = http
                .get(format!("{base}/wiki/entries/{entry_id}/cells"))
                .header("Authorization", &auth)
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap()
                .json()
                .await
                .unwrap();
            let maybe_cell = doc["cells"]
                .as_array()
                .unwrap()
                .iter()
                .find(|c| c["id"] == acp_cell_id);
            if let Some(cell) = maybe_cell
                && cell["body"]["transcript"]
                    .as_str()
                    .unwrap_or_default()
                    .contains("Verified cohort independence.")
            {
                break doc;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("timed out waiting for auto-attached wiki acp cell transcript sync");

    let edges = synced_doc["edges"].as_array().unwrap();
    assert!(
        edges.iter().any(|e| {
            e["from_cell_id"] == anchor_cell_id
                && e["to_cell_id"] == acp_cell_id
                && e["label"] == "verifies"
        }),
        "expected labeled edge from anchor cell to acp cell: {edges:?}"
    );

    // 5. Follow-up dispatch on the same session_id is idempotent (no duplicate acp cell).
    let turn2 = mcp_call(
        "acp_dispatch",
        json!({
            "session_id": session_id,
            "wiki_entry_id": entry_id,
            "task": "Run sensitivity check."
        }),
    )
    .await;
    assert_eq!(turn2["wiki_attach"]["already_attached"], true);
    assert_eq!(turn2["wiki_attach"]["cell_id"], acp_cell_id);

    let after_doc: Value = http
        .get(format!("{base}/wiki/entries/{entry_id}/cells"))
        .header("Authorization", &auth)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let acp_cell_count = after_doc["cells"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|c| c["kind"] == "acp")
        .count();
    assert_eq!(acp_cell_count, 1);

    let stopped = mcp_call(
        "acp_control_session",
        json!({
            "session_id": session_id,
            "action": "stop"
        }),
    )
    .await;
    assert_eq!(stopped["action"], "stop");
    assert_eq!(stopped["session_id"], session_id);

    let detail = mcp_call("acp_get_session", json!({ "session_id": session_id })).await;
    assert_eq!(detail["summary"]["status"], "stopped");

    tokio::time::timeout(Duration::from_secs(10), daemon.stop())
        .await
        .unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn acp_startup_error_persists_error_event_and_details() {
    let daemon = start_test_gateway().await;
    let base = format!("http://{}/api/v1", daemon.addr);
    let http = reqwest::Client::new();
    let auth = format!("Bearer {}", daemon.token);

    let failing_script = r#"
        IFS= read -r init_line
        printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentInfo":{"name":"failing-acp","version":"0.1"},"agentCapabilities":{"mcpCapabilities":{"http":true}},"authMethods":[]}}'
        IFS= read -r new_line
        printf '%s\n' '{"jsonrpc":"2.0","id":2,"error":{"code":-32603,"message":"Internal error","data":{"details":"mcp-client(scifleet): initial connection or tool synchronization failed"}}}'
    "#;

    let harness: Value = http
        .post(format!("{base}/acp/harnesses"))
        .header("Authorization", &auth)
        .json(&json!({
            "name": "Failing Startup Harness",
            "command": "sh",
            "args": ["-c", failing_script],
            "attach_mcp": false,
            "enabled": true
        }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let harness_id = harness["id"].as_str().unwrap();

    let session: Value = http
        .post(format!("{base}/acp/sessions"))
        .header("Authorization", &auth)
        .json(&json!({ "harness_id": harness_id }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let session_id = session["id"].as_str().unwrap();

    let prompt_resp = http
        .post(format!("{base}/acp/sessions/{session_id}/prompt"))
        .header("Authorization", &auth)
        .json(&json!({ "text": "hello" }))
        .send()
        .await
        .unwrap();
    assert_eq!(prompt_resp.status(), reqwest::StatusCode::BAD_GATEWAY);
    let prompt_err: Value = prompt_resp.json().await.unwrap();
    let expected = "protocol error: Internal error: mcp-client(scifleet): initial connection or tool synchronization failed (code -32603)";
    assert_eq!(prompt_err["error"], expected);

    // The error must be persisted into the session's timeline as an `"error"`
    // event (so the UI renders it in the session message list, not only a toast).
    let detail: Value = http
        .get(format!("{base}/acp/sessions/{session_id}"))
        .header("Authorization", &auth)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(detail["status"], "error");
    assert_eq!(detail["last_error"], expected);
    let error_events: Vec<&Value> = detail["events"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|ev| ev["kind"] == "error")
        .collect();
    assert_eq!(error_events.len(), 1, "events: {:?}", detail["events"]);
    assert_eq!(error_events[0]["payload"]["message"], expected);

    tokio::time::timeout(Duration::from_secs(10), daemon.stop())
        .await
        .unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn acp_create_session_auto_start_loads_models_without_prompt() {
    let daemon = start_test_gateway().await;
    let base = format!("http://{}/api/v1", daemon.addr);
    let http = reqwest::Client::new();
    let auth = format!("Bearer {}", daemon.token);

    let script = r#"
        IFS= read -r init_line
        printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentInfo":{"name":"model-acp","version":"1.0"},"agentCapabilities":{"sessionCapabilities":{"close":{}}},"authMethods":[]}}'
        IFS= read -r new_line
        printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"ext-models-1","configOptions":[{"id":"model","name":"Model","category":"model","type":"select","currentValue":"deepseek-v4-flash","options":[{"group":"deepseek-official","name":"DeepSeek","options":[{"value":"deepseek-v4-flash","name":"deepseek-v4-flash"},{"value":"deepseek-v4-pro","name":"deepseek-v4-pro"}]}]},{"id":"reasoning_effort","name":"Reasoning effort","category":"thought_level","type":"select","currentValue":"high","options":[{"value":"low","name":"Low"},{"value":"high","name":"High"}]}]}}'
        while IFS= read -r req; do
            case "$req" in
                *'"method":"session/close"'*)
                    req_id=$(printf '%s' "$req" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
                    printf '{"jsonrpc":"2.0","id":%s,"result":{}}\n' "$req_id"
                    exit 0
                    ;;
            esac
        done
    "#;

    let harness: Value = http
        .post(format!("{base}/acp/harnesses"))
        .header("Authorization", &auth)
        .json(&json!({
            "name": "Auto Start Model Harness",
            "command": "sh",
            "args": ["-c", script],
            "attach_mcp": false,
            "enabled": true
        }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let harness_id = harness["id"].as_str().unwrap();

    // Creating a session with `auto_start: true` warms up the harness in the
    // background so models & effort load automatically before any prompt.
    let created: Value = http
        .post(format!("{base}/acp/sessions"))
        .header("Authorization", &auth)
        .json(&json!({
            "harness_id": harness_id,
            "auto_start": true
        }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let session_id = created["id"].as_str().unwrap().to_string();

    // Calling `/start` immediately coalesces with the in-flight warm-up and
    // returns the hydrated SessionDetail once models are discovered.
    let started: Value = http
        .post(format!("{base}/acp/sessions/{session_id}/start"))
        .header("Authorization", &auth)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(started["status"], "idle");
    assert_eq!(started["live"], true);
    let model_opt = started["config_options"]
        .as_array()
        .unwrap()
        .iter()
        .find(|opt| opt["id"] == "model")
        .expect("model config option should be populated automatically");
    assert_eq!(model_opt["current_value"], "deepseek-v4-flash");
    let option_names: Vec<&str> = model_opt["options"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|o| o["name"].as_str())
        .collect();
    assert_eq!(option_names, vec!["deepseek-v4-flash", "deepseek-v4-pro"]);

    tokio::time::timeout(Duration::from_secs(10), daemon.stop())
        .await
        .unwrap();
}

/// `POST /acp/sessions/{id}/handoff` moves a chat to another harness: the
/// transcript stays, the next prompt carries it to the new harness once, and
/// the divider records the switch.
#[tokio::test]
async fn acp_handoff_switches_harness_and_carries_context_once() {
    let daemon = start_test_gateway().await;
    let base = format!("http://{}/api/v1", daemon.addr);
    let http = reqwest::Client::new();
    let auth = format!("Bearer {}", daemon.token);

    let script = r#"
        IFS= read -r init_line
        printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentInfo":{"name":"handoff-mock","version":"1.0"},"agentCapabilities":{"sessionCapabilities":{"close":{}}},"authMethods":[]}}'
        while IFS= read -r req; do
            case "$req" in
                *'"method":"session/prompt"'*)
                    printf '%s\n' "$req" >> "$HANDOFF_LOG"
                    req_id=$(printf '%s' "$req" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
                    printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"'"$NAME"'","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"ok"}}}}'
                    printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\n' "$req_id"
                    ;;
                *)
                    req_id=$(printf '%s' "$req" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
                    if [ -n "$req_id" ]; then
                        case "$req" in
                            *'"method":"session/new"'*)
                                printf '{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"%s"}}\n' "$req_id" "$NAME"
                                ;;
                            *) printf '{"jsonrpc":"2.0","id":%s,"result":{}}\n' "$req_id" ;;
                        esac
                    fi
                    ;;
            esac
        done
    "#;

    let log = std::env::temp_dir().join(format!("acp-handoff-{}.log", uuid::Uuid::new_v4()));
    let mut harness_ids = Vec::new();
    for name in ["Alpha", "Beta"] {
        let harness: Value = http
            .post(format!("{base}/acp/harnesses"))
            .header("Authorization", &auth)
            .json(&json!({
                "name": name,
                "command": "sh",
                "args": ["-c", script],
                "env": { "NAME": name, "HANDOFF_LOG": log.display().to_string() },
                "attach_mcp": true,
                "mcp_access": "read_only",
                "enabled": true
            }))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        harness_ids.push(harness["id"].as_str().unwrap().to_string());
    }

    let created: Value = http
        .post(format!("{base}/acp/sessions"))
        .header("Authorization", &auth)
        .json(&json!({ "harness_id": harness_ids[0] }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let session_id = created["id"].as_str().unwrap().to_string();
    assert!(created["handoff"].is_null(), "a fresh chat owes nothing");

    let prompt = |text: &str| {
        let http = http.clone();
        let url = format!("{base}/acp/sessions/{session_id}/prompt");
        let auth = auth.clone();
        let body = json!({ "text": text }).to_string();
        async move {
            http.post(url)
                .header("Authorization", auth)
                .header("Content-Type", "application/json")
                .body(body)
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap()
                .json::<Value>()
                .await
                .unwrap()
        }
    };
    let settled = |turn_id: String| {
        let http = http.clone();
        let url = format!("{base}/acp/sessions/{session_id}");
        let auth = auth.clone();
        async move {
            let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
            loop {
                let detail: Value = http
                    .get(&url)
                    .header("Authorization", &auth)
                    .send()
                    .await
                    .unwrap()
                    .json()
                    .await
                    .unwrap();
                if detail["events"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|event| event["kind"] == "turn_end" && event["turn_id"] == turn_id)
                {
                    return detail;
                }
                assert!(tokio::time::Instant::now() < deadline, "turn never settled");
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        }
    };

    let first = prompt("question on Alpha").await;
    settled(first["turn_id"].as_str().unwrap().to_string()).await;

    let handoff_url = format!("{base}/acp/sessions/{session_id}/handoff");
    let same = http
        .post(&handoff_url)
        .header("Authorization", &auth)
        .json(&json!({ "harness_id": harness_ids[0] }))
        .send()
        .await
        .unwrap();
    assert_eq!(same.status(), reqwest::StatusCode::BAD_REQUEST);

    // A legacy read-only target must not override the gateway default.
    let branch = http
        .post(&handoff_url)
        .header("Authorization", &auth)
        .json(&json!({
            "harness_id": harness_ids[1],
            "through_turn_id": first["turn_id"]
        }))
        .send()
        .await
        .unwrap();
    let status = branch.status();
    let branch: Value = branch.json().await.unwrap();
    assert!(status.is_success(), "{status}: {branch}");
    assert_ne!(branch["id"], session_id);
    assert_eq!(branch["mcp_access"], "curate");

    // In-place switches and task workers use the live setting too.
    http.put(format!("{base}/config/runtime.mcp"))
        .header("Authorization", &auth)
        .json(&json!({ "access_mode": "full" }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    let worker = daemon
        .acp
        .create_session(
            serde_json::from_value(json!({
                "harness_id": harness_ids[1], "auto_start": false
            }))
            .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(worker.summary.mcp_access, acp::McpAccessMode::Full);

    let switched: Value = http
        .post(&handoff_url)
        .header("Authorization", &auth)
        .json(&json!({ "harness_id": harness_ids[1] }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(switched["id"], session_id);
    assert_eq!(switched["mcp_access"], "full");
    assert_eq!(switched["harness_id"], harness_ids[1]);
    assert_eq!(switched["external_session_id"], json!(null));
    assert_eq!(switched["handoff"]["context_pending"], true);
    assert_eq!(switched["handoff"]["from_harness_id"], harness_ids[0]);
    let divider = switched["events"]
        .as_array()
        .unwrap()
        .iter()
        .find(|event| event["kind"] == "harness_switched")
        .expect("switch divider");
    assert_eq!(divider["payload"]["to_harness_name"], "Beta");
    assert_eq!(divider["payload"]["restored"], false);

    let second = prompt("question on Beta").await;
    let after = settled(second["turn_id"].as_str().unwrap().to_string()).await;
    assert_eq!(after["external_session_id"], "Beta");
    assert_eq!(after["handoff"]["context_pending"], false);

    let third = prompt("follow-up on Beta").await;
    settled(third["turn_id"].as_str().unwrap().to_string()).await;

    let log_text = std::fs::read_to_string(&log).unwrap();
    let _ = std::fs::remove_file(&log);
    let lines: Vec<&str> = log_text.lines().collect();
    assert_eq!(lines.len(), 3);
    assert!(!lines[0].contains("Conversation context carried over"));
    assert!(lines[1].contains("Conversation context carried over"));
    assert!(lines[1].contains("question on Alpha"));
    assert!(lines[1].contains("question on Beta"));
    assert!(!lines[2].contains("Conversation context carried over"));

    tokio::time::timeout(Duration::from_secs(10), daemon.stop())
        .await
        .unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn list_sessions_filters_workspace_family_and_events_endpoint_pages_cleanly() {
    let daemon = start_test_gateway().await;
    let http = reqwest::Client::new();
    let base = format!("http://{}/api/v1", daemon.addr);

    // Initialize a local Git repository so we can derive worktree workspaces.
    let repo_dir = tempfile::tempdir().unwrap();
    let git = |args: &[&str]| {
        let output = std::process::Command::new("git")
            .args(args)
            .current_dir(repo_dir.path())
            .env("GIT_AUTHOR_NAME", "Test")
            .env("GIT_AUTHOR_EMAIL", "test@example.com")
            .env("GIT_COMMITTER_NAME", "Test")
            .env("GIT_COMMITTER_EMAIL", "test@example.com")
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&output.stderr)
        );
    };
    git(&["init", "-b", "main"]);
    std::fs::write(repo_dir.path().join("README.md"), "hello\n").unwrap();
    git(&["add", "README.md"]);
    git(&["commit", "-m", "initial"]);

    let parent_ws: Value = http
        .post(format!("{base}/acp/workspaces"))
        .bearer_auth(&daemon.token)
        .json(&json!({
            "name": "Main Repo",
            "kind": "local",
            "root_path": repo_dir.path().display().to_string(),
        }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let parent_ws_id = parent_ws["id"].as_str().unwrap().to_string();

    let wt_a: Value = http
        .post(format!("{base}/acp/workspaces/{parent_ws_id}/worktrees"))
        .bearer_auth(&daemon.token)
        .json(&json!({ "branch": "agent/peer-a", "name": "Peer A" }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let wt_a_id = wt_a["id"].as_str().unwrap().to_string();

    let wt_b: Value = http
        .post(format!("{base}/acp/workspaces/{parent_ws_id}/worktrees"))
        .bearer_auth(&daemon.token)
        .json(&json!({ "branch": "agent/peer-b", "name": "Peer B" }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let wt_b_id = wt_b["id"].as_str().unwrap().to_string();

    let other_ws: Value = http
        .post(format!("{base}/acp/workspaces"))
        .bearer_auth(&daemon.token)
        .json(&json!({ "name": "Unrelated Workspace", "kind": "managed" }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let other_ws_id = other_ws["id"].as_str().unwrap().to_string();

    let script = r#"
        IFS= read -r init
        printf '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{}}}\n'
        IFS= read -r new
        printf '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"peer-test"}}\n'
        IFS= read -r prompt
        printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"peer-test","update":{"sessionUpdate":"tool_call","toolCallId":"tc-1","title":"Inspect auth.rs","kind":"read","status":"completed","rawOutput":"%s"}}}\n' "$(printf 'x%.0s' $(seq 1 200))"
        printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"peer-test","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Checked auth.rs"}}}}\n'
        printf '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}\n'
        cat >/dev/null
    "#;
    let harness = daemon
        .acp
        .create_harness(
            &serde_json::from_value(json!({
                "name": "PeerFixture",
                "command": "sh",
                "args": ["-c", script],
            }))
            .unwrap(),
        )
        .await
        .unwrap();

    let create_in = |ws_id: &str, title: &str| {
        let http = http.clone();
        let base = base.clone();
        let token = daemon.token.clone();
        let harness_id = harness.id.clone();
        let ws_id = ws_id.to_string();
        let title = title.to_string();
        async move {
            http.post(format!("{base}/acp/sessions"))
                .bearer_auth(&token)
                .json(&json!({
                    "harness_id": harness_id,
                    "workspace_id": ws_id,
                    "title": title,
                }))
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap()
                .json::<Value>()
                .await
                .unwrap()["id"]
                .as_str()
                .unwrap()
                .to_string()
        }
    };

    let s_self = create_in(&parent_ws_id, "Self Session").await;
    let s_peer_same = create_in(&parent_ws_id, "Same Workspace Peer").await;
    let s_wt_a = create_in(&wt_a_id, "Worktree A Peer").await;
    let s_wt_b = create_in(&wt_b_id, "Worktree B Peer").await;
    let s_other = create_in(&other_ws_id, "Other Workspace Session").await;

    // Run one turn in `s_peer_same` so it has persisted timeline events and becomes live (`idle`).
    let turn = daemon
        .acp
        .send_prompt_tracked(&s_peer_same, "Check auth.rs".into())
        .await
        .unwrap();
    let outcome = tokio::time::timeout(TEST_TIMEOUT, turn.outcome)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(outcome.stop_reason, "end_turn");

    // 1. Exact workspace match + exclude self.
    let exact: Vec<Value> = http
        .get(format!("{base}/acp/sessions"))
        .bearer_auth(&daemon.token)
        .query(&[
            ("workspace_id", parent_ws_id.as_str()),
            ("exclude_session_id", s_self.as_str()),
        ])
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let exact_ids: Vec<&str> = exact.iter().filter_map(|s| s["id"].as_str()).collect();
    assert_eq!(exact_ids, vec![s_peer_same.as_str()]);

    // 2. Parent workspace with include_worktrees=true sees parent peer + both worktrees, not self or unrelated.
    let family: Vec<Value> = http
        .get(format!("{base}/acp/sessions"))
        .bearer_auth(&daemon.token)
        .query(&[
            ("workspace_id", parent_ws_id.as_str()),
            ("include_worktrees", "true"),
            ("exclude_session_id", s_self.as_str()),
        ])
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let mut family_ids: Vec<&str> = family.iter().filter_map(|s| s["id"].as_str()).collect();
    family_ids.sort();
    let mut expected_family = vec![s_peer_same.as_str(), s_wt_a.as_str(), s_wt_b.as_str()];
    expected_family.sort();
    assert_eq!(family_ids, expected_family);
    assert!(!family_ids.contains(&s_other.as_str()));

    // 3. Querying from worktree A with include_worktrees=true resolves the same family (parent + sibling worktree B).
    let from_wt: Vec<Value> = http
        .get(format!("{base}/acp/sessions"))
        .bearer_auth(&daemon.token)
        .query(&[
            ("workspace_id", wt_a_id.as_str()),
            ("include_worktrees", "true"),
            ("exclude_session_id", s_wt_a.as_str()),
        ])
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let mut from_wt_ids: Vec<&str> = from_wt.iter().filter_map(|s| s["id"].as_str()).collect();
    from_wt_ids.sort();
    let mut expected_from_wt = vec![s_self.as_str(), s_peer_same.as_str(), s_wt_b.as_str()];
    expected_from_wt.sort();
    assert_eq!(from_wt_ids, expected_from_wt);

    // 4. Status filtering (`idle` vs invalid -> 400).
    let idle_only: Vec<Value> = http
        .get(format!("{base}/acp/sessions"))
        .bearer_auth(&daemon.token)
        .query(&[
            ("workspace_id", parent_ws_id.as_str()),
            ("include_worktrees", "true"),
            ("status", "idle"),
        ])
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(idle_only.len(), 1);
    assert_eq!(idle_only[0]["id"], s_peer_same);

    let bad_status = http
        .get(format!("{base}/acp/sessions"))
        .bearer_auth(&daemon.token)
        .query(&[("status", "not_a_status")])
        .send()
        .await
        .unwrap();
    assert_eq!(bad_status.status(), reqwest::StatusCode::BAD_REQUEST);

    // 5. Lightweight bounded events endpoint with kind filter, payload cap, limit, and after_seq.
    let tool_page: Value = http
        .get(format!("{base}/acp/sessions/{s_peer_same}/events"))
        .bearer_auth(&daemon.token)
        .query(&[
            ("kinds", "tool_call,assistant_message"),
            ("max_payload_chars", "80"),
        ])
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(tool_page["session_id"], s_peer_same);
    assert_eq!(tool_page["workspace_id"], parent_ws_id);
    assert_eq!(tool_page["status"], "idle");
    assert_eq!(tool_page["live"], true);
    let last_seq = tool_page["last_seq"].as_i64().unwrap();
    assert!(last_seq > 0);
    let events = tool_page["events"].as_array().unwrap();
    assert!(
        events
            .iter()
            .all(|e| matches!(e["kind"].as_str(), Some("tool_call" | "assistant_message")))
    );
    let tool_event = events
        .iter()
        .find(|e| e["kind"] == "tool_call")
        .expect("tool_call event present");
    assert_eq!(tool_event["payload"]["_truncated"], true);

    // A task can page backwards within its bound turn without picking up
    // unrelated events or moving the session-wide polling cursor.
    let turn = tool_event["turn_id"].as_str().unwrap();
    let before = events.last().unwrap()["seq"].as_i64().unwrap();
    for (id, count) in [(turn, 1), ("another-turn", 0)] {
        let page: Value = http
            .get(format!("{base}/acp/sessions/{s_peer_same}/events"))
            .bearer_auth(&daemon.token)
            .query(&[
                ("turn_id", id),
                ("kinds", "tool_call,assistant_message"),
                ("before_seq", &before.to_string()),
            ])
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(page["last_seq"], last_seq);
        assert_eq!(page["total_matching_events"], count);
        if count == 1 {
            assert_eq!(page["events"][0]["seq"], tool_event["seq"]);
            assert_eq!(page["events"][0]["payload"]["rawOutput"], "x".repeat(200));
        }
    }

    // Incremental poll with after_seq=last_seq returns 0 new events while preserving last_seq.
    let tail_page: Value = http
        .get(format!("{base}/acp/sessions/{s_peer_same}/events"))
        .bearer_auth(&daemon.token)
        .query(&[("after_seq", last_seq.to_string())])
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(tail_page["events"].as_array().unwrap().len(), 0);
    assert_eq!(tail_page["last_seq"], last_seq);

    // Limit returns the latest N matching events and reports skipped_older_events.
    let limited: Value = http
        .get(format!("{base}/acp/sessions/{s_peer_same}/events"))
        .bearer_auth(&daemon.token)
        .query(&[("limit", "1")])
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(limited["events"].as_array().unwrap().len(), 1);
    assert!(limited["total_matching_events"].as_u64().unwrap() >= 3);
    assert_eq!(
        limited["skipped_older_events"].as_u64().unwrap() + 1,
        limited["total_matching_events"].as_u64().unwrap()
    );

    // Unknown session returns 404.
    let missing = http
        .get(format!("{base}/acp/sessions/does-not-exist/events"))
        .bearer_auth(&daemon.token)
        .send()
        .await
        .unwrap();
    assert_eq!(missing.status(), reqwest::StatusCode::NOT_FOUND);

    // 6. OpenAPI schema advertises the new endpoint and session list filters.
    let openapi: Value = http
        .get(format!("{base}/api-docs/openapi.json"))
        .bearer_auth(&daemon.token)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(
        openapi["paths"]["/api/v1/acp/sessions/{id}/events"]["get"].is_object(),
        "OpenAPI should expose /api/v1/acp/sessions/{{id}}/events"
    );
    let session_params = openapi["paths"]["/api/v1/acp/sessions"]["get"]["parameters"]
        .as_array()
        .unwrap();
    for expected in [
        "workspace_id",
        "include_worktrees",
        "status",
        "exclude_session_id",
    ] {
        assert!(
            session_params.iter().any(|p| p["name"] == expected),
            "OpenAPI /api/v1/acp/sessions missing query param `{expected}`"
        );
    }

    tokio::time::timeout(Duration::from_secs(10), daemon.stop())
        .await
        .unwrap();
}

#[tokio::test]
async fn runtime_acp_default_permission_mode_and_overrides_via_http() {
    let daemon = start_test_gateway().await;
    let base = format!("http://{}/api/v1", daemon.addr);
    let http = reqwest::Client::new();

    // 1. Default runtime.acp config starts at "ask".
    let cfg: Value = http
        .get(format!("{base}/config/runtime.acp"))
        .bearer_auth(&daemon.token)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(cfg["values"]["default_permission_mode"], "ask");
    assert_eq!(cfg["restart_required"], false);

    // 2. Create a harness inheriting the global default, and a workspace inheriting it.
    let harness: Value = http
        .post(format!("{base}/acp/harnesses"))
        .bearer_auth(&daemon.token)
        .json(&json!({
            "name": "Global Default Test Harness",
            "command": "true",
            "args": [],
            "env": {},
            "env_remove": [],
            "permission_mode": null,
            "attach_mcp": false,
            "enabled": true
        }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(harness["permission_mode"].is_null());
    let harness_id = harness["id"].as_str().unwrap().to_string();

    let ws: Value = http
        .post(format!("{base}/acp/workspaces"))
        .bearer_auth(&daemon.token)
        .json(&json!({ "name": "Perm Inheritance WS" }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(ws["permission_mode"].is_null());
    let ws_id = ws["id"].as_str().unwrap().to_string();

    // 3. Update global default live to auto_allow_workspace -> new session picks it up.
    http.put(format!("{base}/config/runtime.acp"))
        .bearer_auth(&daemon.token)
        .json(&json!({ "default_permission_mode": "auto_allow_workspace" }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();

    let s_global: Value = http
        .post(format!("{base}/acp/sessions"))
        .bearer_auth(&daemon.token)
        .json(&json!({
            "harness_id": harness_id,
            "workspace_id": ws_id,
            "auto_start": false
        }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(s_global["permission_mode"], "auto_allow_workspace");

    // 4. Harness override beats global default.
    http.put(format!("{base}/acp/harnesses/{harness_id}"))
        .bearer_auth(&daemon.token)
        .json(&json!({
            "name": "Global Default Test Harness",
            "command": "true",
            "args": [],
            "env": {},
            "env_remove": [],
            "permission_mode": "auto_allow_all",
            "attach_mcp": false,
            "enabled": true
        }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();

    let s_harness: Value = http
        .post(format!("{base}/acp/sessions"))
        .bearer_auth(&daemon.token)
        .json(&json!({
            "harness_id": harness_id,
            "workspace_id": ws_id,
            "auto_start": false
        }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(s_harness["permission_mode"], "auto_allow_all");

    // 5. Workspace override beats harness override and global default.
    let ws_patched: Value = http
        .patch(format!("{base}/acp/workspaces/{ws_id}"))
        .bearer_auth(&daemon.token)
        .json(&json!({ "permission_mode": "ask" }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(ws_patched["permission_mode"], "ask");

    let s_ws: Value = http
        .post(format!("{base}/acp/sessions"))
        .bearer_auth(&daemon.token)
        .json(&json!({
            "harness_id": harness_id,
            "workspace_id": ws_id,
            "auto_start": false
        }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(s_ws["permission_mode"], "ask");

    // 6. Explicit session permission beats workspace override.
    let s_explicit: Value = http
        .post(format!("{base}/acp/sessions"))
        .bearer_auth(&daemon.token)
        .json(&json!({
            "harness_id": harness_id,
            "workspace_id": ws_id,
            "permission_mode": "auto_allow_all",
            "auto_start": false
        }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(s_explicit["permission_mode"], "auto_allow_all");

    // 7. Resetting workspace and harness back to inherit restores global default.
    let ws_cleared: Value = http
        .patch(format!("{base}/acp/workspaces/{ws_id}"))
        .bearer_auth(&daemon.token)
        .json(&json!({ "permission_mode": null }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(ws_cleared["permission_mode"].is_null());

    http.put(format!("{base}/acp/harnesses/{harness_id}"))
        .bearer_auth(&daemon.token)
        .json(&json!({
            "name": "Global Default Test Harness",
            "command": "true",
            "args": [],
            "env": {},
            "env_remove": [],
            "permission_mode": "inherit",
            "attach_mcp": false,
            "enabled": true
        }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();

    let s_back_to_global: Value = http
        .post(format!("{base}/acp/sessions"))
        .bearer_auth(&daemon.token)
        .json(&json!({
            "harness_id": harness_id,
            "workspace_id": ws_id,
            "auto_start": false
        }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(s_back_to_global["permission_mode"], "auto_allow_workspace");

    tokio::time::timeout(Duration::from_secs(10), daemon.stop())
        .await
        .unwrap();
}
