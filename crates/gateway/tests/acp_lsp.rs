//! Saved Rust code queries through the authenticated workspace API and ACP relay.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::time::Duration;

use acp::mcp::relay::{BUILTIN_RESEARCH, RelayTarget};
use eventsource_stream::Eventsource;
use futures::StreamExt;
use gateway::testing::{TestGateway, start_test_gateway_with_lsp};
use reqwest::{Client, StatusCode};
use serde_json::{Value, json};

const SOURCE: &str = "mod math;\n\nfn main() {\n    /* 😀 */ math::double(21);\n}\n";
const TARGET: &str = "// Math module\n\npub fn double(n: i32) -> i32 { n * 2 }\npub fn indirect(n: i32) -> i32 { double(n) }\n";
const COLUMN: u32 = 20;

struct Fixture {
    daemon: TestGateway,
    dir: tempfile::TempDir,
    project: PathBuf,
    workspace_id: String,
    client: Client,
    grant: String,
}

impl Fixture {
    async fn start() -> Self {
        Self::with_diagnostics(false).await
    }

    async fn with_diagnostics(pull: bool) -> Self {
        let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/lsp-server.mjs");
        let mut args = vec![script.to_string_lossy().into_owned()];
        if pull {
            args.push("--pull".into());
        }
        let args = serde_json::to_string(&args).unwrap();
        let catalog = format!(
            r#"
[[servers]]
id = "rust-analyzer"
language = "rust"
extensions = ["rs"]
roots = ["Cargo.toml"]
command = "node"
args = {args}

[servers.configuration]
checkOnSave = false
"#,
        );
        Self::with_catalog(&catalog).await
    }

    async fn with_catalog(catalog: &str) -> Self {
        let daemon = start_test_gateway_with_lsp(catalog).await;
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path().join("Rust project 中文");
        std::fs::create_dir_all(project.join("src")).unwrap();
        std::fs::write(
            project.join("Cargo.toml"),
            "[package]\nname = \"fixture\"\nversion = \"0.0.0\"\n",
        )
        .unwrap();
        std::fs::write(project.join("src/main.rs"), SOURCE.replace('\n', "\r\n")).unwrap();
        std::fs::write(project.join("src/math.rs"), TARGET).unwrap();
        std::fs::write(dir.path().join("outside.rs"), TARGET).unwrap();
        let workspaces = daemon.acp.workspaces();
        let workspace = workspaces
            .create(
                &serde_json::from_value(json!({
                    "name": "Rust project",
                    "kind": "local",
                    "root_path": project,
                }))
                .unwrap(),
            )
            .await
            .unwrap();
        let harness = daemon
            .acp
            .create_harness(
                &serde_json::from_value(json!({"name": "Test harness", "command": "unused"}))
                    .unwrap(),
            )
            .await
            .unwrap();
        let session = daemon
            .acp
            .create_session(
                serde_json::from_value(json!({
                    "harness_id": harness.id,
                    "workspace_id": workspace.id,
                    "attach_mcp": true,
                    "mcp_access": "read_only",
                }))
                .unwrap(),
            )
            .await
            .unwrap();
        let grant = daemon
            .acp
            .relay()
            .grants
            .grant(
                &session.summary.id,
                BTreeSet::from([RelayTarget::Builtin(BUILTIN_RESEARCH.to_owned())]),
            )
            .await
            .unwrap();
        Self {
            daemon,
            dir,
            project,
            workspace_id: workspace.id,
            client: Client::new(),
            grant,
        }
    }

    fn origin(&self) -> String {
        format!("http://{}", self.daemon.addr)
    }

    fn workspace_url(&self) -> String {
        format!(
            "{}/api/v1/acp/workspaces/{}",
            self.origin(),
            self.workspace_id
        )
    }

    fn definition(&self, query: &Value) -> reqwest::RequestBuilder {
        self.client
            .post(format!("{}/lsp/definition", self.workspace_url()))
            .bearer_auth(&self.daemon.token)
            .json(query)
    }

    fn server_status(&self, path: &str) -> reqwest::RequestBuilder {
        self.client
            .get(format!("{}/lsp/server", self.workspace_url()))
            .query(&[("path", path)])
    }

    fn change_server(&self, args: &Value) -> reqwest::RequestBuilder {
        self.client
            .post(format!("{}/lsp/server", self.workspace_url()))
            .json(args)
    }

    async fn set_access(&self, access: &str) {
        let response = self
            .client
            .put(format!("{}/api/v1/config/runtime.acp", self.origin()))
            .bearer_auth(&self.daemon.token)
            .json(&json!({"lsp_access": access}))
            .send()
            .await
            .unwrap();
        assert!(
            response.status().is_success(),
            "{}",
            response.text().await.unwrap()
        );
    }

    async fn rpc(&self, method: &str, params: Value) -> Value {
        self.rpc_at(
            &format!("/mcp-relay/builtin/{BUILTIN_RESEARCH}/mcp"),
            &self.grant,
            method,
            params,
        )
        .await
    }

    async fn rpc_at(&self, path: &str, token: &str, method: &str, params: Value) -> Value {
        self.client
            .post(format!("{}{path}", self.origin()))
            .bearer_auth(token)
            .json(&json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap()
    }

    async fn agent_definition(&self, query: &Value) -> Value {
        let mut arguments = query.clone();
        arguments["action"] = json!("definition");
        self.agent(arguments).await
    }

    async fn agent(&self, arguments: Value) -> Value {
        self.rpc(
            "tools/call",
            json!({"name": "code_intel", "arguments": arguments}),
        )
        .await
    }

    async fn editor(&self, arguments: Value) -> Value {
        self.client
            .post(format!("{}/lsp/query", self.workspace_url()))
            .bearer_auth(&self.daemon.token)
            .json(&arguments)
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap()
    }

    async fn save_main(&self, text: &str) {
        let original = std::fs::read_to_string(self.project.join("src/main.rs")).unwrap();
        let response = self
            .client
            .put(format!("{}/file", self.workspace_url()))
            .query(&[("path", "src/main.rs")])
            .bearer_auth(&self.daemon.token)
            .json(&json!({"original": original, "text": text}))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NO_CONTENT);
    }

    fn events(&self, method: &str) -> Vec<Value> {
        std::fs::read_to_string(self.project.join(".lsp-test-events"))
            .unwrap_or_default()
            .lines()
            .map(|line| serde_json::from_str::<Value>(line).unwrap())
            .filter(|event| event["method"] == method)
            .collect()
    }

    async fn stop(self) {
        self.daemon.stop().await;
        drop(self.dir);
    }
}

fn code_intel(list: &Value) -> Option<&Value> {
    list["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .find(|tool| tool["name"] == "code_intel")
}

fn source_query() -> Value {
    json!({"path": "src/main.rs", "line": 4, "column": COLUMN})
}

fn tool_result(response: &Value) -> Value {
    assert_eq!(response["result"]["isError"], false, "{response}");
    serde_json::from_str(response["result"]["content"][0]["text"].as_str().unwrap()).unwrap()
}

#[tokio::test]
async fn scoped_agent_and_editor_reuse_a_server_and_resolve_the_same_saved_definition() {
    let fixture = Fixture::start().await;
    fixture.set_access("disabled").await;
    let query = source_query();
    assert_eq!(
        fixture.definition(&query).send().await.unwrap().status(),
        StatusCode::FORBIDDEN
    );
    assert!(code_intel(&fixture.rpc("tools/list", json!({})).await).is_none());
    fixture.set_access("editor").await;
    assert!(code_intel(&fixture.rpc("tools/list", json!({})).await).is_none());
    fixture.set_access("editor_and_agent").await;

    let listed = fixture.rpc("tools/list", json!({})).await;
    let tool = code_intel(&listed).expect("a workspace relay tool");
    assert_eq!(tool["annotations"]["readOnlyHint"], true);
    assert_eq!(
        tool["inputSchema"]["properties"]["action"]["enum"],
        json!([
            "status",
            "symbols",
            "search_symbols",
            "definition",
            "references",
            "hover",
            "diagnostics"
        ])
    );
    let direct = fixture
        .rpc_at("/mcp", &fixture.daemon.token, "tools/list", json!({}))
        .await;
    assert!(code_intel(&direct).is_none());
    assert_eq!(fixture.events("initialize").len(), 0);

    // Start from the agent before any workspace file has been opened.
    let agent = tool_result(&fixture.agent_definition(&query).await);
    assert_eq!(agent["items"].as_array().unwrap().len(), 1, "{agent}");
    assert_eq!(agent["items"][0]["path"], "src/math.rs");
    assert_eq!(agent["items"][0]["line"], 3);
    assert_eq!(agent["items"][0]["column"], 8);
    assert_eq!(agent["outside_workspace"], true);
    let editor: Value = fixture
        .definition(&query)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(agent, editor);
    assert_eq!(fixture.events("initialize").len(), 1);
    assert_eq!(fixture.events("definition")[0]["character"], COLUMN - 1);

    let mut stale = query.clone();
    stale["expected_revision"] = json!("old");
    let response = fixture.definition(&stale).send().await.unwrap();
    assert_eq!(response.status(), StatusCode::CONFLICT);
    let mut escape = query.clone();
    escape["path"] = json!("../outside.rs");
    assert_eq!(
        fixture.agent_definition(&escape).await["result"]["isError"],
        true
    );
    let mut spoof = query.clone();
    spoof["workspace_id"] = json!("forged");
    assert_eq!(
        fixture.agent_definition(&spoof).await["result"]["isError"],
        true
    );

    // One dropped request cannot stop the shared language server or occupy
    // the only slot while another query needs a result.
    let mut slow = query.clone();
    slow["column"] = json!(COLUMN + 1);
    let slow_request = fixture.definition(&slow);
    let task = tokio::spawn(slow_request.send());
    tokio::time::timeout(Duration::from_secs(5), async {
        while fixture.events("definition").len() < 3 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    task.abort();
    let another = tokio::time::timeout(Duration::from_secs(3), fixture.agent_definition(&query))
        .await
        .unwrap();
    assert_eq!(tool_result(&another), agent);
    assert_eq!(fixture.events("initialize").len(), 1);

    std::fs::write(
        fixture.project.join("src/main.rs"),
        format!("// Saved edit\n{SOURCE}"),
    )
    .unwrap();
    let mut saved_edit = query.clone();
    saved_edit["line"] = json!(5);
    let refreshed = tool_result(&fixture.agent_definition(&saved_edit).await);
    assert_ne!(refreshed["revision"], agent["revision"]);
    assert_eq!(refreshed["items"], agent["items"]);
    assert_eq!(fixture.events("initialize").len(), 1);

    fixture.set_access("editor").await;
    assert_eq!(
        fixture.agent_definition(&query).await["result"]["isError"],
        true
    );
    fixture.set_access("disabled").await;
    tokio::time::timeout(Duration::from_secs(5), async {
        while fixture.events("exit").is_empty() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    fixture.stop().await;
}

#[tokio::test]
async fn code_intel_reports_capabilities_and_queries_symbols_references_hover_and_diagnostics() {
    let fixture = Fixture::start().await;
    fixture.set_access("editor_and_agent").await;
    let status = tool_result(
        &fixture
            .agent(json!({"action": "status", "path": "src/main.rs"}))
            .await,
    );
    assert_eq!(status["state"], "not_started");
    assert_eq!(status["installed"], true);
    assert_eq!(status["language"], "rust");
    assert!(fixture.events("initialize").is_empty());

    let symbols = tool_result(
        &fixture
            .agent(json!({"action": "symbols", "path": "src/main.rs"}))
            .await,
    );
    assert_eq!(symbols["items"][0]["kind"], "function");
    assert_eq!(symbols["items"][0]["container"], "main");
    let search = tool_result(
        &fixture
            .agent(json!({"action": "search_symbols", "path": "src/main.rs", "query": "double"}))
            .await,
    );
    assert_eq!(search["items"][0]["path"], "src/math.rs");
    assert_eq!(search["items"].as_array().unwrap().len(), 1);
    assert_eq!(search["outside_workspace"], true);
    let empty = tool_result(
        &fixture
            .agent(json!({"action": "search_symbols", "path": "src/main.rs", "query": "absent"}))
            .await,
    );
    assert_eq!(empty["state"], "ready");
    assert_eq!(empty["items"], json!([]));
    let mut hover_query = source_query();
    hover_query["action"] = json!("hover");
    let hover = tool_result(&fixture.agent(hover_query.clone()).await);
    assert_eq!(hover, fixture.editor(hover_query).await);
    assert_eq!(hover["range"]["column"], COLUMN);
    assert_eq!(
        hover["text"],
        "fn double(n: i32) -> i32\n\nDouble a number."
    );

    let mut references = source_query();
    references["action"] = json!("references");
    let calls = tool_result(&fixture.agent(references.clone()).await);
    assert_eq!(calls["items"].as_array().unwrap().len(), 2);
    references["include_declaration"] = json!(true);
    references["limit"] = json!(1);
    let first = tool_result(&fixture.agent(references.clone()).await);
    assert_eq!(first["items"][0]["path"], "src/main.rs");
    assert_eq!(first["truncated"], true);
    references["cursor"] = first["next_cursor"].clone();
    references["limit"] = json!(2);
    let second = tool_result(&fixture.agent(references.clone()).await);
    assert_eq!(second["items"][0]["path"], "src/math.rs");
    assert!(second["next_cursor"].is_null());
    let mut different = references.clone();
    different["include_declaration"] = json!(false);
    assert_eq!(
        tool_error_state(&fixture.agent(different).await),
        "stale_cursor"
    );

    let response = fixture
        .client
        .get(format!("{}/lsp/diagnostic-events", fixture.workspace_url()))
        .bearer_auth(&fixture.daemon.token)
        .query(&[("path", "src/main.rs")])
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    let mut snapshots = response
        .bytes_stream()
        .eventsource()
        .map(|event| serde_json::from_str::<Value>(&event.unwrap().data).unwrap());
    let before = tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(snapshot) = snapshots.next().await {
            if snapshot["state"] == "ready" {
                return snapshot;
            }
        }
        panic!("diagnostic stream ended");
    })
    .await
    .unwrap();
    assert_eq!(before["version"], "versioned");
    assert_eq!(before["items"].as_array().unwrap().len(), 2);
    let mut diagnostics = json!({"action": "diagnostics", "path": "src/main.rs"});
    assert_eq!(
        tool_result(&fixture.agent(diagnostics.clone()).await),
        before
    );
    diagnostics["severity"] = json!("error");
    let errors = tool_result(&fixture.agent(diagnostics.clone()).await);
    assert_eq!(errors["items"].as_array().unwrap().len(), 1);
    assert_eq!(errors["items"][0]["related"].as_array().unwrap().len(), 1);
    assert_eq!(errors["outside_workspace"], true);

    let changed = format!("{SOURCE}// fixed\n");
    fixture.save_main(&changed).await;
    assert_eq!(
        tool_error_state(&fixture.agent(references).await),
        "stale_cursor"
    );
    let updated = tokio::time::timeout(Duration::from_secs(6), async {
        while let Some(snapshot) = snapshots.next().await {
            if snapshot["state"] == "ready" && snapshot["revision"] != before["revision"] {
                return snapshot;
            }
        }
        panic!("diagnostic stream ended");
    })
    .await
    .unwrap();
    assert_eq!(updated["items"], json!([]));
    assert_eq!(updated["version"], "versioned");
    assert_eq!(fixture.events("save").len(), 1);
    drop(snapshots);

    for filename in ["waiting.rs", "unversioned.rs"] {
        std::fs::write(fixture.project.join("src").join(filename), SOURCE).unwrap();
    }
    let waiting = tool_result(
        &fixture
            .agent(json!({"action": "diagnostics", "path": "src/waiting.rs"}))
            .await,
    );
    assert_eq!(waiting["state"], "pending");
    assert_eq!(waiting["items"], json!([]));
    assert_eq!(waiting["retry_after_ms"], 500);
    let unversioned = tokio::time::timeout(Duration::from_secs(4), async {
        loop {
            let report = tool_result(
                &fixture
                    .agent(json!({"action": "diagnostics", "path": "src/unversioned.rs"}))
                    .await,
            );
            if report["version"] == "unversioned" {
                break report;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(unversioned["items"].as_array().unwrap().len(), 2);
    assert_eq!(fixture.events("initialize").len(), 1);
    fixture.stop().await;
}

fn tool_error_state(response: &Value) -> String {
    assert_eq!(response["result"]["isError"], true, "{response}");
    let value: Value =
        serde_json::from_str(response["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    value["state"].as_str().unwrap().to_owned()
}

#[tokio::test]
async fn pulls_diagnostics_and_reuses_the_report_until_it_is_invalidated() {
    let fixture = Fixture::with_diagnostics(true).await;
    fixture.set_access("editor_and_agent").await;
    let query = json!({"action": "diagnostics", "path": "src/main.rs"});
    let report = tool_result(&fixture.agent(query.clone()).await);
    assert_eq!(report["version"], "versioned");
    assert_eq!(report["capabilities"]["pull_diagnostics"], true);
    assert_eq!(fixture.events("diagnostic").len(), 1);
    assert_eq!(tool_result(&fixture.agent(query.clone()).await), report);
    assert_eq!(fixture.events("diagnostic").len(), 1);
    fixture.save_main(&format!("{SOURCE}// fixed\n")).await;
    let updated = tool_result(&fixture.agent(query).await);
    assert_eq!(updated["items"], json!([]));
    assert_eq!(updated["version"], "versioned");
    assert_eq!(fixture.events("diagnostic").len(), 2);
    fixture.stop().await;
}

#[tokio::test]
async fn a_stalled_query_returns_a_timeout_to_the_agent() {
    let fixture = Fixture::start().await;
    fixture.set_access("editor_and_agent").await;
    let mut query = source_query();
    query["column"] = json!(COLUMN + 1);
    let response = tokio::time::timeout(Duration::from_secs(14), fixture.agent_definition(&query))
        .await
        .unwrap();
    assert_eq!(tool_error_state(&response), "timeout");
    fixture.stop().await;
}

#[tokio::test]
async fn draft_views_isolate_queries_and_replay_after_server_exit() {
    let fixture = Fixture::start().await;
    fixture.set_access("editor_and_agent").await;

    let mut hover = source_query();
    hover["action"] = json!("hover");
    let view = |id: &str, marker: &str| {
        let mut query = hover.clone();
        query["draft"] = json!({"id": id, "documents": [
            {"path": "src/main.rs", "text": format!("{SOURCE}// fixed\n")},
            {"path": "src/math.rs", "text": format!("{TARGET}// view: {marker}\n")},
        ]});
        query
    };
    let first = view(&"a".repeat(32), "first");
    let second = view(&"b".repeat(32), "second");
    let (first_hover, second_hover, saved) = tokio::join!(
        fixture.editor(first.clone()),
        fixture.editor(second.clone()),
        fixture.agent(hover.clone()),
    );
    let saved = tool_result(&saved);
    assert_eq!(first_hover["source"], "draft");
    assert_eq!(second_hover["source"], "draft");
    assert_eq!(saved["source"], "saved");
    assert!(
        first_hover["text"]
            .as_str()
            .unwrap()
            .ends_with("View: first.")
    );
    assert!(
        second_hover["text"]
            .as_str()
            .unwrap()
            .ends_with("View: second.")
    );
    assert!(!saved["text"].as_str().unwrap().contains("View:"));
    assert_eq!(fixture.events("initialize").len(), 3);

    let mut clean_source = first.clone();
    clean_source["draft"]["documents"]
        .as_array_mut()
        .unwrap()
        .remove(0);
    let cross_file = fixture.editor(clean_source).await;
    assert!(
        cross_file["text"]
            .as_str()
            .unwrap()
            .ends_with("View: first.")
    );

    let root = &fixture.project;
    std::fs::write(root.join(".lsp-test-crash"), []).unwrap();
    assert_eq!(fixture.editor(first.clone()).await, first_hover);
    assert_eq!(fixture.events("crash").len(), 1);
    assert_eq!(fixture.events("initialize").len(), 4);
    assert_eq!(fixture.editor(second.clone()).await, second_hover);

    let mut diagnostics = first.clone();
    diagnostics["action"] = json!("diagnostics");
    let report = tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let report = fixture.editor(diagnostics.clone()).await;
            if report["state"] == "ready" {
                break report;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(report["source"], "draft");
    assert_eq!(report["items"], json!([]));

    let mut dropped = first.clone();
    dropped["draft"]["documents"].as_array_mut().unwrap().pop();
    let without_math_draft = fixture.editor(dropped).await;
    assert!(
        !without_math_draft["text"]
            .as_str()
            .unwrap()
            .contains("View:")
    );
    assert!(fixture.events("save").is_empty());
    assert_eq!(
        std::fs::read_to_string(root.join("src/math.rs")).unwrap(),
        TARGET
    );

    // Keep the saved math document open in the server's diagnostic cache.
    let _ = tool_result(
        &fixture
            .agent(json!({
                "action": "diagnostics", "path": "src/math.rs",
            }))
            .await,
    );

    // A concurrent disk edit still uses the existing conditional-save contract.
    std::fs::write(
        root.join("src/math.rs"),
        format!("{TARGET}// view: external\n"),
    )
    .unwrap();
    let conflict = fixture
        .client
        .put(format!("{}/file", fixture.workspace_url()))
        .query(&[("path", "src/math.rs")])
        .bearer_auth(&fixture.daemon.token)
        .json(&json!({"original": TARGET, "text": format!("{TARGET}// view: first\n")}))
        .send()
        .await
        .unwrap();
    assert_eq!(conflict.status(), StatusCode::PRECONDITION_FAILED);
    tokio::time::sleep(Duration::from_millis(1100)).await;
    assert_eq!(fixture.editor(first.clone()).await, first_hover);
    assert!(
        tool_result(&fixture.agent(hover.clone()).await)["text"]
            .as_str()
            .unwrap()
            .ends_with("View: external.")
    );

    let save = fixture
        .client
        .put(format!("{}/file", fixture.workspace_url()))
        .query(&[("path", "src/math.rs")])
        .bearer_auth(&fixture.daemon.token)
        .json(&json!({
            "original": format!("{TARGET}// view: external\n"),
            "text": format!("{TARGET}// view: first\n"),
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(save.status(), StatusCode::NO_CONTENT);
    tokio::time::sleep(Duration::from_millis(1100)).await;
    assert!(
        tool_result(&fixture.agent(hover.clone()).await)["text"]
            .as_str()
            .unwrap()
            .ends_with("View: first.")
    );
    assert_eq!(fixture.editor(hover).await["source"], "saved");
    assert_eq!(fixture.editor(second).await, second_hover);

    let mut invalid = first.clone();
    invalid["draft"]["documents"][1]["path"] = json!("../outside.rs");
    let post = |query: &Value| {
        fixture
            .client
            .post(format!("{}/lsp/query", fixture.workspace_url()))
            .json(query)
    };
    assert_eq!(
        post(&first).send().await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        post(&invalid)
            .bearer_auth(&fixture.daemon.token)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNPROCESSABLE_ENTITY
    );
    fixture.set_access("disabled").await;
    assert_eq!(
        post(&first)
            .bearer_auth(&fixture.daemon.token)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    tokio::time::timeout(Duration::from_secs(4), async {
        while fixture.events("exit").len() < 3 {
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    })
    .await
    .unwrap();
    fixture.stop().await;
}

#[tokio::test]
async fn crash_loops_are_bounded_and_private_processes_expire() {
    let fixture = Fixture::start().await;
    fixture.set_access("editor_and_agent").await;
    let post = |query: &Value| {
        fixture
            .client
            .post(format!("{}/lsp/query", fixture.workspace_url()))
            .bearer_auth(&fixture.daemon.token)
            .json(query)
    };
    let mut hover = source_query();
    hover["action"] = json!("hover");
    let crash = fixture.project.join(".lsp-test-crash-always");
    std::fs::write(&crash, []).unwrap();
    for _ in 0..3 {
        let response = post(&hover).send().await.unwrap();
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(
            response.json::<Value>().await.unwrap()["code"],
            "server_unavailable"
        );
    }
    assert_eq!(fixture.events("initialize").len(), 3);
    std::fs::remove_file(crash).unwrap();

    hover["draft"] = json!({"id": "c".repeat(32), "documents": [
        {"path": "src/math.rs", "text": format!("{TARGET}// view: private\n")},
    ]});
    assert_eq!(fixture.editor(hover).await["source"], "draft");
    let process = fixture.events("initialize").last().unwrap()["pid"].clone();
    tokio::time::timeout(Duration::from_secs(20), async {
        while !fixture
            .events("exit")
            .iter()
            .any(|event| event["pid"] == process)
        {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .unwrap();
    fixture.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires the built GUI and Playwright Chromium"]
async fn monaco_f12_and_acp_agent_share_one_process() {
    let fixture = Fixture::start().await;
    fixture.set_access("editor_and_agent").await;
    let agent = tool_result(&fixture.agent_definition(&source_query()).await);
    let mut browser = tokio::process::Command::new("node");
    browser
        .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../apps/gui"))
        .arg("tests/acp-lsp.mjs")
        .env("LSP_TEST_GATEWAY", fixture.origin())
        .env("LSP_TEST_TOKEN", &fixture.daemon.token)
        .env("LSP_TEST_WORKSPACE", &fixture.workspace_id)
        .env("LSP_TEST_DEFINITION", agent["items"][0].to_string())
        .kill_on_drop(true);
    let result = tokio::time::timeout(Duration::from_secs(90), browser.status()).await;
    assert!(result.unwrap().unwrap().success());
    assert_eq!(fixture.events("initialize").len(), 2);
    assert_eq!(fixture.events("definition").len(), 3);
    let completions = fixture.events("completion");
    assert!(!completions.is_empty());
    assert!(
        completions
            .iter()
            .all(|query| query["position"] == json!({"line": 1, "character": 3}))
    );
    assert_eq!(
        std::fs::read_to_string(fixture.project.join("src/math.rs")).unwrap(),
        TARGET
    );
    assert_eq!(
        tool_result(&fixture.agent_definition(&source_query()).await),
        agent
    );
    assert_eq!(fixture.events("initialize").len(), 2);
    fixture.stop().await;
}

#[tokio::test]
async fn language_server_management_requires_editor_access_and_a_pinned_version() {
    let fixture = Fixture::start().await;
    fixture.set_access("disabled").await;
    let source = "src/main.rs";
    let invalid = json!({"path":source,"revision":0,"version":"https://example.test/unpinned"});
    assert_eq!(
        fixture.server_status(source).send().await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
    let status = |source: &str| {
        fixture
            .server_status(source)
            .bearer_auth(&fixture.daemon.token)
    };
    let change = |body: &Value| {
        fixture
            .change_server(body)
            .bearer_auth(&fixture.daemon.token)
    };
    assert_eq!(
        status(source).send().await.unwrap().status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        change(&invalid).send().await.unwrap().status(),
        StatusCode::FORBIDDEN
    );
    fixture.set_access("editor").await;
    let status: Value = status(source)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(status["analysis"]["source"], "system");
    assert_eq!(status["analysis"]["server"], "rust-analyzer");
    assert_eq!(status["revision"], 0);
    assert!(fixture.events("initialize").is_empty());
    assert_eq!(
        change(&invalid).send().await.unwrap().status(),
        StatusCode::BAD_REQUEST
    );
    let stale = json!({"path":source,"revision":42,"version":"2026-12-21"});
    assert_eq!(
        change(&stale).send().await.unwrap().status(),
        StatusCode::CONFLICT
    );
    fixture.stop().await;
}

#[tokio::test]
#[ignore = "downloads pinned Pyright releases from npm and requires Node.js or its runtime source"]
async fn installs_updates_and_restores_pinned_pyright() {
    let fixture = Fixture::with_catalog(include_str!("../../lsp/languages.toml")).await;
    let file = "src/sample.py";
    std::fs::write(
        fixture.project.join(file),
        "answer: int = 42\nprint(answer)\n",
    )
    .unwrap();
    fixture.set_access("editor_and_agent").await;
    let request = |version: Option<&str>, revision| {
        fixture
            .change_server(&json!({"path":file,"version":version,"revision":revision}))
            .bearer_auth(&fixture.daemon.token)
            .timeout(Duration::from_secs(200))
    };
    let (first, concurrent) = tokio::join!(
        request(Some("1.1.413"), 0).send(),
        request(Some("1.1.413"), 0).send(),
    );
    for response in [first.unwrap(), concurrent.unwrap()] {
        let code = response.status();
        let payload: Value = response.json().await.unwrap();
        assert_eq!(code, StatusCode::OK, "{payload}");
        assert_eq!(payload["analysis"]["source"], "managed");
        assert_eq!(payload["analysis"]["version"], "1.1.413");
        assert_eq!(payload["revision"], 1);
    }
    let hover = json!({"path": file, "action": "hover", "line": 2, "column": 8});
    let response = fixture.editor(hover.clone()).await;
    assert!(
        response["text"].as_str().unwrap().contains("answer"),
        "{response}"
    );
    let updated: Value = request(Some("1.1.414"), 1)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(updated["analysis"]["version"], "1.1.414");
    assert_eq!(updated["previous"], "1.1.413");
    assert_eq!(updated["revision"], 2);
    let agent = tool_result(&fixture.agent(json!({"path":file,"action":"status"})).await);
    assert_eq!(agent["version"], "1.1.414");
    assert!(
        fixture.editor(hover.clone()).await["text"]
            .as_str()
            .unwrap()
            .contains("answer")
    );
    // A broken rollback candidate must not replace an active release or
    // consume its revision. Repair the disposable fixture and retry offline.
    let root = fixture
        .daemon
        .acp
        .state_dir()
        .parent()
        .unwrap()
        .join("language-servers");
    let persisted: Value =
        serde_json::from_slice(&std::fs::read(root.join("selection.json")).unwrap()).unwrap();
    let previous_entry = root.join(persisted["pyright"]["previous"]["entry"].as_str().unwrap());
    let original_entry = std::fs::read(&previous_entry).unwrap();
    std::fs::write(&previous_entry, "process.exit(1);").unwrap();
    let failed = request(None, 2).send().await.unwrap();
    assert_eq!(failed.status(), StatusCode::BAD_GATEWAY);
    assert_eq!(
        serde_json::from_slice::<Value>(&std::fs::read(root.join("selection.json")).unwrap())
            .unwrap(),
        persisted,
    );
    assert!(
        fixture.editor(hover.clone()).await["text"]
            .as_str()
            .unwrap()
            .contains("answer")
    );
    std::fs::write(previous_entry, original_entry).unwrap();

    let restored: Value = request(None, 2)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(restored["analysis"]["version"], "1.1.413");
    assert_eq!(restored["revision"], 3);
    let revision = request(Some("1.1.414"), 1).send().await.unwrap();
    assert_eq!(revision.status(), StatusCode::CONFLICT);
    assert!(
        fixture.editor(hover).await["text"]
            .as_str()
            .unwrap()
            .contains("answer")
    );
    fixture.stop().await;
}

#[tokio::test]
#[ignore = "downloads the pinned native rust-analyzer for a supported release target"]
async fn installs_pinned_native_rust_analyzer() {
    let fixture = Fixture::with_catalog(include_str!("../../lsp/languages.toml")).await;
    fixture.set_access("editor").await;
    let status: Value = fixture
        .server_status("src/main.rs")
        .bearer_auth(&fixture.daemon.token)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let version = status["releases"][0]
        .as_str()
        .expect("supported release target");
    let response = fixture
        .change_server(&json!({"path":"src/main.rs","version":version,"revision":0}))
        .bearer_auth(&fixture.daemon.token)
        .timeout(Duration::from_secs(200))
        .send()
        .await
        .unwrap();
    let code = response.status();
    let result: Value = response.json().await.unwrap();
    assert_eq!(code, StatusCode::OK, "{result}");
    assert_eq!(result["analysis"]["source"], "managed");
    assert_eq!(result["analysis"]["version"], version);
    assert_eq!(result["revision"], 1);
    fixture.stop().await;
}

#[tokio::test]
async fn registry_and_handshake_require_local_editor_access() {
    let fixture = Fixture::start().await;
    fixture.set_access("disabled").await;
    let url = format!("{}/lsp/servers", fixture.workspace_url());
    let list = || fixture.client.get(&url).bearer_auth(&fixture.daemon.token);
    let check = || {
        fixture
            .client
            .post(format!("{url}/rust-analyzer/check"))
            .bearer_auth(&fixture.daemon.token)
    };
    assert_eq!(list().send().await.unwrap().status(), StatusCode::FORBIDDEN);
    assert_eq!(
        check().send().await.unwrap().status(),
        StatusCode::FORBIDDEN
    );
    fixture.set_access("editor").await;
    let entries: Value = list()
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(entries[0]["languages"], json!(["rust"]));
    assert_eq!(entries[0]["status"]["analysis"]["server"], "rust-analyzer");
    assert_eq!(
        check().send().await.unwrap().status(),
        StatusCode::NO_CONTENT
    );
    assert!(fixture.events("initialize").is_empty());
    for request in [
        json!({"server":"unknown","revision":0,"version":"latest"}),
        json!({"server":"rust-analyzer","path":"src/main.rs","revision":0}),
        json!({"server":"rust-analyzer","revision":0,"version":"latest"}),
    ] {
        assert_eq!(
            fixture
                .change_server(&request)
                .bearer_auth(&fixture.daemon.token)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::BAD_REQUEST
        );
    }
    fixture.stop().await;
}

#[tokio::test]
#[ignore = "installs locked language servers from npm with Node.js and npm"]
async fn installs_locked_npm_servers_and_resolves_typescript_across_languages() {
    let fixture = Fixture::with_catalog(include_str!("../../lsp/registry.toml")).await;
    fixture.set_access("editor_and_agent").await;
    for (server, version) in [
        ("typescript-language-server", "6.0.0"),
        ("bash-language-server", "5.6.0"),
        ("yaml-language-server", "1.18.0"),
        ("vscode-json-language-server", "4.10.0"),
        ("vscode-html-language-server", "4.10.0"),
        ("vscode-css-language-server", "4.10.0"),
    ] {
        let response = fixture
            .change_server(&json!({"server":server, "version":version, "revision":0}))
            .bearer_auth(&fixture.daemon.token)
            .timeout(Duration::from_secs(200))
            .send()
            .await
            .unwrap();
        let code = response.status();
        let body: Value = response.json().await.unwrap();
        assert_eq!(code, StatusCode::OK, "{server}: {body}");
        assert_eq!(body["analysis"]["source"], "managed");
        assert_eq!(body["analysis"]["version"], version);
    }
    for (file, text) in [
        (
            "tsconfig.json",
            r#"{"compilerOptions":{"jsx":"preserve","allowJs":true}}"#,
        ),
        (
            "helper.ts",
            "export function double(n: number) { return n * 2; }",
        ),
        (
            "main.tsx",
            "import { double } from './helper';\nconst x = double(21);",
        ),
    ] {
        std::fs::write(fixture.project.join(file), text).unwrap();
    }
    let query = json!({"action":"definition","path":"main.tsx","line":2,"column":12});
    let editor = fixture.editor(query.clone()).await;
    assert_eq!(editor["items"][0]["path"], "helper.ts", "{editor}");
    let agent = tool_result(&fixture.agent(query).await);
    assert_eq!(agent["items"], editor["items"]);
    fixture.stop().await;
}

#[tokio::test]
async fn mixed_language_documents_share_one_server_and_keep_their_language_ids() {
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/lsp-server.mjs");
    let args = serde_json::to_string(&[script]).unwrap();
    let fixture = Fixture::with_catalog(&format!(
        r#"
[[servers]]
id = "rust-analyzer"
command = "node"
args = {args}
initialization_options = {{ option = "fixture" }}
configuration = {{ checkOnSave = false }}
[[languages]]
id = "typescript"
extensions = ["ts"]
servers = ["rust-analyzer"]
workspace_root_fallback = true
[[languages]]
id = "typescriptreact"
extensions = ["tsx"]
servers = ["rust-analyzer"]
workspace_root_fallback = true
"#
    ))
    .await;
    fixture.set_access("editor_and_agent").await;
    for file in ["a.ts", "b.tsx"] {
        std::fs::write(fixture.project.join(file), "double(21)").unwrap();
        fixture
            .editor(json!({"action":"hover","path":file,"line":1,"column":2}))
            .await;
    }
    let init = fixture.events("initialize");
    assert_eq!(init.len(), 1);
    assert_eq!(init[0]["options"], json!({"option":"fixture"}));
    let opened = fixture.events("open");
    assert_eq!(opened[0]["languageId"], "typescript");
    assert_eq!(opened[1]["languageId"], "typescriptreact");
    assert_eq!(opened[0]["pid"], opened[1]["pid"]);
    fixture.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires texlab on PATH, the built GUI and Playwright Chromium"]
async fn enable_texlab_in_monaco() {
    let fixture = Fixture::with_catalog(include_str!("../../lsp/registry.toml")).await;
    std::fs::write(
        fixture.project.join("main.tex"),
        r"\documentclass{article}
\begin{document}
\section{Introduction}\label{sec:intro}
See \ref{sec:intro}.
\sect
\end{document}
",
    )
    .unwrap();
    let mut browser = tokio::process::Command::new("node");
    browser
        .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../apps/gui"))
        .arg("tests/acp-texlab.mjs")
        .env("LSP_TEST_GATEWAY", fixture.origin())
        .env("LSP_TEST_TOKEN", &fixture.daemon.token)
        .env("LSP_TEST_WORKSPACE", &fixture.workspace_id)
        .kill_on_drop(true);
    let result = tokio::time::timeout(Duration::from_secs(90), browser.status()).await;
    fixture.stop().await;
    assert!(result.unwrap().unwrap().success());
}

#[tokio::test]
async fn global_lsp_access_covers_existing_and_future_workspaces() {
    let fixture = Fixture::start().await;
    assert!(code_intel(&fixture.rpc("tools/list", json!({})).await).is_none());
    let root = tempfile::tempdir().unwrap();
    std::fs::write(root.path().join("Cargo.toml"), "").unwrap();
    std::fs::write(root.path().join("main.rs"), SOURCE).unwrap();
    let second = fixture
        .daemon
        .acp
        .workspaces()
        .create(
            &serde_json::from_value(
                json!({"kind":"local","name":"Second","root_path":root.path()}),
            )
            .unwrap(),
        )
        .await
        .unwrap();
    assert!(
        serde_json::to_value(&second)
            .unwrap()
            .get("lsp_access")
            .is_none()
    );
    let urls = [
        format!("{}/lsp/server?path=src/main.rs", fixture.workspace_url()),
        format!(
            "{}/api/v1/acp/workspaces/{}/lsp/server?path=main.rs",
            fixture.origin(),
            second.id
        ),
        format!("{}/api/v1/lsp/servers", fixture.origin()),
    ];
    for expected in [StatusCode::OK, StatusCode::FORBIDDEN] {
        if expected == StatusCode::FORBIDDEN {
            fixture.set_access("disabled").await;
        }
        for url in &urls {
            let response = fixture
                .client
                .get(url)
                .bearer_auth(&fixture.daemon.token)
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), expected, "{url}");
        }
    }
    fixture.stop().await;
}
