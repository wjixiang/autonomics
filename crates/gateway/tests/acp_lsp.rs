//! Saved Rust definitions through the authenticated workspace API and ACP relay.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::time::Duration;

use acp::mcp::relay::{BUILTIN_RESEARCH, RelayTarget};
use gateway::testing::{TestGateway, start_test_gateway_with_lsp};
use reqwest::{Client, StatusCode};
use serde_json::{Value, json};

const SOURCE: &str = "mod math;\n\nfn main() {\n    /* 😀 */ math::double(21);\n}\n";
const TARGET: &str = "// Math module\n\npub fn double(n: i32) -> i32 { n * 2 }\n";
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
        let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/lsp-server.mjs");
        let arg = serde_json::to_string(&script.to_string_lossy()).unwrap();
        let catalog = format!(
            r#"
[[servers]]
id = "rust-analyzer"
language = "rust"
extensions = ["rs"]
roots = ["Cargo.toml"]
command = "node"
args = [{arg}]

[servers.configuration]
checkOnSave = false
"#,
        );
        let daemon = start_test_gateway_with_lsp(&catalog).await;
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

    async fn set_access(&self, access: &str) {
        let response = self
            .client
            .patch(self.workspace_url())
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
        self.rpc(
            "tools/call",
            json!({"name": "code_intel", "arguments": arguments}),
        )
        .await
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
        json!(["definition"])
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
    assert_eq!(fixture.events("initialize").len(), 1);
    assert_eq!(fixture.events("definition").len(), 2);
    assert_eq!(
        tool_result(&fixture.agent_definition(&source_query()).await),
        agent
    );
    assert_eq!(fixture.events("initialize").len(), 1);
    fixture.stop().await;
}
