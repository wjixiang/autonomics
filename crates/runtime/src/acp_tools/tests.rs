use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use research_tools::ToolResult;
use research_tools::tools::{ExecutionMode, ProgressLog, ToolContext, ToolRegistration};
use serde_json::{Value, json};

use super::{acp_tools, sanitize_workspace_name, truncate_chars};

fn find_tool<'a>(tools: &'a [ToolRegistration], name: &str) -> &'a ToolRegistration {
    tools
        .iter()
        .find(|t| t.definition.name == name)
        .unwrap_or_else(|| panic!("missing tool `{name}`"))
}

fn parse_tool_json(result: &ToolResult) -> Value {
    assert!(
        !result.is_error.unwrap_or(false),
        "expected tool success, got error: {}",
        result.text_content()
    );
    serde_json::from_str(&result.text_content())
        .unwrap_or_else(|e| panic!("invalid JSON output ({e}): {}", result.text_content()))
}

#[test]
fn sanitize_workspace_name_and_truncate_chars_handle_edge_cases() {
    assert_eq!(
        sanitize_workspace_name("  RNA Seq / Cohort #1  ").as_deref(),
        Some("RNA-Seq-Cohort-1")
    );
    assert_eq!(sanitize_workspace_name(".."), None);
    assert_eq!(sanitize_workspace_name("   "), None);

    let (short, truncated) = truncate_chars("你好世界abc", 3);
    assert_eq!(short, "你好世");
    assert!(truncated);
    let (full, truncated) = truncate_chars("hello", 10);
    assert_eq!(full, "hello");
    assert!(!truncated);
}

#[tokio::test]
async fn acp_tools_registers_expected_surface_only_when_manager_installed() {
    let caller = "/root/researcher";
    assert!(acp_tools(None, caller).is_empty());

    let dir = tempfile::tempdir().unwrap();
    let storage = acp::AcpStorage::open_in_memory().await.unwrap();
    let manager = acp::AcpManager::new(storage, dir.path().to_path_buf(), None)
        .await
        .unwrap();

    let tools = acp_tools(Some(manager), caller);
    let names: Vec<&str> = tools.iter().map(|t| t.definition.name.as_str()).collect();
    assert_eq!(
        names,
        [
            "acp_list_harnesses",
            "acp_list_sessions",
            "acp_dispatch",
            "acp_list_workspaces",
            "acp_manage_workspace",
            "acp_get_session",
            "acp_control_session",
        ]
    );
    assert_eq!(
        find_tool(&tools, "acp_dispatch")
            .implementation
            .execution_mode(),
        ExecutionMode::Async
    );
    assert_eq!(
        find_tool(&tools, "acp_list_harnesses")
            .implementation
            .execution_mode(),
        ExecutionMode::Sync
    );
}

#[tokio::test]
async fn acp_list_harnesses_filters_disabled_and_never_leaks_env() {
    let dir = tempfile::tempdir().unwrap();
    let storage = acp::AcpStorage::open_in_memory().await.unwrap();
    let manager = acp::AcpManager::new(storage, dir.path().to_path_buf(), None)
        .await
        .unwrap();

    manager
        .create_harness(&acp::HarnessInput {
            name: "Bio Codex".into(),
            preset: Some("codex".into()),
            command: "sh".into(),
            args: vec![],
            env: BTreeMap::from([("SECRET_API_KEY".into(), "super-secret-value".into())]),
            env_remove: vec![],
            default_cwd: None,
            auth_method: None,
            permission_mode: Some(acp::PermissionMode::AutoAllowWorkspace),
            description: Some("Fast statistical scripting".into()),
            tags: vec!["python".into(), "stats".into()],
            attach_mcp: true,
            mcp_access: acp::McpAccessMode::ReadOnly,
            enabled: true,
        })
        .await
        .unwrap();
    manager
        .create_harness(&acp::HarnessInput {
            name: "Disabled Harness".into(),
            preset: None,
            command: "sh".into(),
            args: vec![],
            env: BTreeMap::new(),
            env_remove: vec![],
            default_cwd: None,
            auth_method: None,
            permission_mode: Some(acp::PermissionMode::Ask),
            description: None,
            tags: vec![],
            attach_mcp: false,
            mcp_access: acp::McpAccessMode::ReadOnly,
            enabled: false,
        })
        .await
        .unwrap();

    let caller = "/root/researcher";
    let tools = acp_tools(Some(manager), caller);
    let list_tool = find_tool(&tools, "acp_list_harnesses");

    let res = list_tool.implementation.execute(json!({})).await.unwrap();
    assert!(!res.text_content().contains("super-secret-value"));
    let body = parse_tool_json(&res);
    assert_eq!(body["count"], 1);
    assert_eq!(body["harnesses"][0]["name"], "Bio Codex");
    assert_eq!(
        body["harnesses"][0]["description"],
        "Fast statistical scripting"
    );
    assert_eq!(body["harnesses"][0]["tags"], json!(["python", "stats"]));

    let all_res = list_tool
        .implementation
        .execute(json!({ "include_disabled": true }))
        .await
        .unwrap();
    let all_body = parse_tool_json(&all_res);
    assert_eq!(all_body["count"], 2);
}

#[cfg(unix)]
#[tokio::test]
async fn acp_dispatch_full_lifecycle_workspace_clamping_followup_and_control() {
    let dir = tempfile::tempdir().unwrap();
    let storage = acp::AcpStorage::open_in_memory().await.unwrap();
    let manager = acp::AcpManager::new(storage, dir.path().to_path_buf(), None)
        .await
        .unwrap();

    let script = r#"
        IFS= read -r init_line
        printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentInfo":{"name":"bio-mock","title":"Bio Mock","version":"1.0"},"agentCapabilities":{"sessionCapabilities":{"close":{}}},"authMethods":[]}}'
        IFS= read -r new_line
        printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"ext-bio-1","configOptions":[{"id":"model","name":"Model","category":"model","currentValue":"fast","options":[{"value":"fast","name":"Fast"},{"value":"deep","name":"Deep"}]}]}}'
        IFS= read -r prompt_1
        printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"ext-bio-1","update":{"sessionUpdate":"plan","entries":[{"content":"Run DESeq2","status":"completed"}]}}}'
        printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"ext-bio-1","update":{"sessionUpdate":"tool_call","toolCallId":"tc-1","title":"Run DESeq2 script","kind":"execute","status":"completed","locations":[{"path":"results/deseq2.tsv"}]}}}'
        printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"ext-bio-1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Turn 1 complete: 42 DEGs found."}}}}'
        printf '%s\n' '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}'
        IFS= read -r prompt_2
        printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"ext-bio-1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Turn 2 complete: volcano plot saved."}}}}'
        printf '%s\n' '{"jsonrpc":"2.0","id":4,"result":{"stopReason":"end_turn"}}'
        IFS= read -r cfg_req
        printf '%s\n' '{"jsonrpc":"2.0","id":5,"result":{"configOptions":[{"id":"model","name":"Model","category":"model","currentValue":"deep","options":[{"value":"fast","name":"Fast"},{"value":"deep","name":"Deep"}]}]}}'
        IFS= read -r close_req
        printf '%s\n' '{"jsonrpc":"2.0","id":6,"result":{}}'
    "#;

    let harness = manager
        .create_harness(&acp::HarnessInput {
            name: "Bio Runner".into(),
            preset: Some("codex".into()),
            command: "sh".into(),
            args: vec!["-c".into(), script.into()],
            env: BTreeMap::new(),
            env_remove: vec![],
            default_cwd: None,
            auth_method: None,
            permission_mode: Some(acp::PermissionMode::AutoAllowWorkspace),
            description: Some("Runs DESeq2 and R scripts".into()),
            tags: vec!["bioinformatics".into()],
            attach_mcp: false,
            mcp_access: acp::McpAccessMode::ReadOnly,
            enabled: true,
        })
        .await
        .unwrap();

    let caller = "/root/researcher";
    let tools = acp_tools(Some(manager.clone()), caller);
    let dispatch = find_tool(&tools, "acp_dispatch");
    let list_sessions = find_tool(&tools, "acp_list_sessions");
    let get_session = find_tool(&tools, "acp_get_session");
    let control = find_tool(&tools, "acp_control_session");

    // 1. Dispatch turn 1 requesting AutoAllowAll (must clamp to AutoAllowWorkspace)
    //    and a managed workspace folder.
    let progress_buf = Arc::new(Mutex::new(ProgressLog::new()));
    let ctx = ToolContext {
        output: Some(progress_buf.clone()),
        ..ToolContext::default()
    };
    let turn1_res = dispatch
        .implementation
        .execute_with_context(
            json!({
                "harness": "Bio Runner",
                "title": "DESeq2 cohort check",
                "workspace_name": "Cohort A / Run 1",
                "permission_mode": "auto_allow_all",
                "wiki_entry_id": "wiki-entry-42",
                "task": "Run differential expression on cohort A."
            }),
            &ctx,
        )
        .await
        .unwrap();
    let turn1 = parse_tool_json(&turn1_res);
    let session_id = turn1["session_id"].as_str().unwrap().to_string();

    assert_eq!(turn1["harness_id"], harness.id);
    assert_eq!(turn1["permission_mode"], "auto_allow_workspace");
    assert_eq!(turn1["permission_clamped_to_harness_max"], true);
    assert_eq!(turn1["wiki_entry_id"], "wiki-entry-42");
    assert_eq!(turn1["stop_reason"], "end_turn");
    assert_eq!(turn1["assistant_text"], "Turn 1 complete: 42 DEGs found.");
    assert_eq!(turn1["touched_paths"], json!(["results/deseq2.tsv"]));
    let expected_ws = dir
        .path()
        .join("workspaces")
        .join("Cohort-A-Run-1")
        .canonicalize()
        .unwrap();
    assert_eq!(turn1["cwd"], expected_ws.display().to_string());

    // Live metadata and progress records were populated during execution.
    let meta = ctx.metadata.lock().unwrap().clone();
    assert_eq!(meta["kind"], "acp_dispatch");
    assert_eq!(meta["session_id"], session_id);
    let progress_records = progress_buf.lock().unwrap().snapshot();
    assert!(
        progress_records
            .iter()
            .any(|r| r.label.as_deref() == Some("Run DESeq2 script")),
        "expected tool call progress record: {progress_records:?}"
    );
    assert!(
        progress_records
            .iter()
            .any(|r| r.kind == "finished" && r.status.as_deref() == Some("success")),
        "expected finished progress record: {progress_records:?}"
    );

    // 2. Follow-up turn reuses the same live session.
    let turn2_res = dispatch
        .implementation
        .execute(json!({
            "session_id": session_id,
            "task": "Generate volcano plot."
        }))
        .await
        .unwrap();
    let turn2 = parse_tool_json(&turn2_res);
    assert_eq!(turn2["session_id"], session_id);
    assert_eq!(
        turn2["assistant_text"],
        "Turn 2 complete: volcano plot saved."
    );

    // 3. acp_list_sessions filters by wiki_entry_id and only_mine.
    let sessions_res = list_sessions
        .implementation
        .execute(json!({
            "wiki_entry_id": "wiki-entry-42",
            "only_mine": true
        }))
        .await
        .unwrap();
    let sessions_json = parse_tool_json(&sessions_res);
    assert_eq!(sessions_json["total_matched"], 1);
    assert_eq!(sessions_json["sessions"][0]["id"], session_id);
    assert_eq!(
        sessions_json["sessions"][0]["created_by_agent"],
        "/root/researcher"
    );

    // 4. acp_get_session filters events by kind.
    let detail_res = get_session
        .implementation
        .execute(json!({
            "session_id": session_id,
            "kinds": ["assistant_message"]
        }))
        .await
        .unwrap();
    let detail_json = parse_tool_json(&detail_res);
    assert_eq!(detail_json["events"].as_array().unwrap().len(), 2);

    // 5. acp_control_session updates live config option and stops session.
    let cfg_res = control
        .implementation
        .execute(json!({
            "session_id": session_id,
            "action": "set_config_option",
            "config_id": "model",
            "value": "deep"
        }))
        .await
        .unwrap();
    let cfg_json = parse_tool_json(&cfg_res);
    assert_eq!(cfg_json["config_options"][0]["current_value"], "deep");

    let stop_res = control
        .implementation
        .execute(json!({
            "session_id": session_id,
            "action": "stop"
        }))
        .await
        .unwrap();
    let stop_json = parse_tool_json(&stop_res);
    assert_eq!(stop_json["summary"]["status"], "stopped");
}

#[cfg(unix)]
#[tokio::test]
async fn acp_dispatch_abort_cancels_inflight_external_turn() {
    let dir = tempfile::tempdir().unwrap();
    let storage = acp::AcpStorage::open_in_memory().await.unwrap();
    let manager = acp::AcpManager::new(storage, dir.path().to_path_buf(), None)
        .await
        .unwrap();

    let script = r#"
        IFS= read -r init_line
        printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentInfo":{"name":"slow-mock","title":"Slow Mock","version":"1.0"},"agentCapabilities":{"sessionCapabilities":{"close":{}}},"authMethods":[]}}'
        IFS= read -r new_line
        printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"ext-slow-1"}}'
        # Cancellation can arrive before the prompt is sent.
        prompt_sent=false
        while IFS= read -r line; do
            case "$line" in
                *'"method":"session/prompt"'*) prompt_sent=true ;;
                *'"method":"session/cancel"'*)
                    printf '%s\n' '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"cancelled"}}'
                    ;;
                *'"method":"session/close"'*)
                    if [ "$prompt_sent" = true ]; then
                        printf '%s\n' '{"jsonrpc":"2.0","id":4,"result":{}}'
                    else
                        printf '%s\n' '{"jsonrpc":"2.0","id":3,"result":{}}'
                    fi
                    break
                    ;;
            esac
        done
    "#;

    let harness = manager
        .create_harness(&acp::HarnessInput {
            name: "Slow Mock".into(),
            preset: None,
            command: "sh".into(),
            args: vec!["-c".into(), script.into()],
            env: BTreeMap::new(),
            env_remove: vec![],
            default_cwd: None,
            auth_method: None,
            permission_mode: Some(acp::PermissionMode::Ask),
            description: None,
            tags: vec![],
            attach_mcp: false,
            mcp_access: acp::McpAccessMode::ReadOnly,
            enabled: true,
        })
        .await
        .unwrap();

    let session = manager
        .create_session(acp::CreateSessionRequest {
            workspace_id: None,
            harness_id: harness.id,
            title: Some("Cancel test".into()),
            cwd: Some(dir.path().display().to_string()),
            additional_dirs: vec![],
            permission_mode: Some(acp::PermissionMode::Ask),
            attach_mcp: Some(false),
            mcp_access: None,
            created_by_agent: Some("/root/researcher".into()),
            wiki_entry_id: None,
            linked_skill_roots: vec![],
            standing_instructions: None,
            auto_start: false,
        })
        .await
        .unwrap();
    let sid = session.summary.id.clone();

    let caller = "/root/researcher";
    let tools = acp_tools(Some(manager.clone()), caller);
    let dispatch_fn = Arc::clone(&find_tool(&tools, "acp_dispatch").implementation);

    let mut rx = manager.subscribe();
    let sid_for_task = sid.clone();
    let handle = tokio::spawn(async move {
        let _ = dispatch_fn
            .execute_with_context(
                json!({
                    "session_id": sid_for_task,
                    "task": "run a long task"
                }),
                &ToolContext::default(),
            )
            .await;
    });

    // Wait until the turn is actually running before aborting the background task.
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let Ok(detail) = manager.get_session(&sid).await
                && detail.summary.status == acp::SessionStatus::Running
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("session never entered running state");

    handle.abort();

    // The Drop guard should have cancelled the external turn cleanly.
    let stop_reason = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let Ok(acp::AcpGatewayEvent::TurnFinished {
                session_id,
                stop_reason,
                ..
            }) = rx.recv().await
                && session_id == sid
            {
                return stop_reason;
            }
        }
    })
    .await
    .expect("expected TurnFinished after task abort");
    assert_eq!(stop_reason, "cancelled");

    manager.stop_session(&sid).await.unwrap();
}

/// Configure a repository enough for commits and worktrees.
fn init_repo(repo: &std::path::Path) {
    let git = |args: &[&str]| {
        let out = std::process::Command::new("git")
            .args(["-C", &repo.display().to_string()])
            .args(args)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_SYSTEM", "/dev/null")
            .output()
            .unwrap();
        assert!(out.status.success(), "git {args:?}: {:?}", out.stderr);
    };
    git(&["init", "-q", "-b", "main"]);
    git(&["config", "user.email", "test@example.invalid"]);
    git(&["config", "user.name", "Test"]);
    git(&["config", "commit.gpgsign", "false"]);
    std::fs::write(repo.join("README.md"), "hello\n").unwrap();
    git(&["add", "."]);
    git(&["commit", "-q", "-m", "init"]);
}

#[tokio::test]
async fn workspace_tools_create_list_and_change_workspaces() {
    let dir = tempfile::tempdir().unwrap();
    let storage = acp::AcpStorage::open_in_memory().await.unwrap();
    let manager = acp::AcpManager::new(storage, dir.path().to_path_buf(), None)
        .await
        .unwrap();
    let caller = "/root/researcher";
    let tools = acp_tools(Some(manager.clone()), caller);
    let list = find_tool(&tools, "acp_list_workspaces");
    let manage = find_tool(&tools, "acp_manage_workspace");

    let error_of = |input: Value| {
        let manage = manage;
        async move {
            let result = manage.implementation.execute(input).await.unwrap();
            assert!(
                result.is_error.unwrap_or(false),
                "expected an error, got: {}",
                result.text_content()
            );
            result.text_content()
        }
    };

    let created = parse_tool_json(
        &manage
            .implementation
            .execute(json!({ "action": "create_managed", "name": "QC report" }))
            .await
            .unwrap(),
    );
    assert_eq!(created["created"], true);
    let id = created["workspace"]["id"].as_str().unwrap().to_owned();
    assert_eq!(created["workspace"]["kind"], "managed");
    assert_eq!(created["workspace"]["created_by_agent"], "/root/researcher");

    // A second call of the same name makes another workspace, never a merge.
    let second = parse_tool_json(
        &manage
            .implementation
            .execute(json!({ "action": "create_managed", "name": "QC report" }))
            .await
            .unwrap(),
    );
    assert_ne!(second["workspace"]["id"], id.as_str());

    let raw = tempfile::tempdir().unwrap();
    std::fs::write(raw.path().join("raw.tsv"), "a\tb\n").unwrap();
    let mounted = parse_tool_json(
        &manage
            .implementation
            .execute(json!({
                "action": "add_mount",
                "workspace": id,
                "mount": {
                    "path": raw.path().display().to_string(),
                    "link_skills": true,
                    "description": "Raw counts"
                }
            }))
            .await
            .unwrap(),
    );
    assert_eq!(mounted["workspace"]["mounts"][0]["access"], "read_only");
    assert_eq!(
        mounted["workspace"]["mounts"][0]["path"],
        raw.path().canonicalize().unwrap().display().to_string()
    );
    assert_eq!(mounted["workspace"]["mounts"][0]["link_skills"], true);
    // A mount of a directory that is not there is refused.
    assert!(
        error_of(json!({
            "action": "add_mount",
            "workspace": id,
            "mount": { "path": raw.path().join("missing").display().to_string() }
        }))
        .await
        .contains("not a directory")
    );

    let listed = parse_tool_json(
        &list
            .implementation
            .execute(json!({ "kind": "managed" }))
            .await
            .unwrap(),
    );
    assert_eq!(listed["total_matched"], 2);
    let row = listed["workspaces"]
        .as_array()
        .unwrap()
        .iter()
        .find(|ws| ws["id"] == id)
        .cloned()
        .unwrap();
    assert_eq!(row["session_count"], 0);
    assert_eq!(
        row["outputs_dir"],
        format!("{}/outputs", row["root_path"].as_str().unwrap())
    );
    assert_eq!(
        parse_tool_json(
            &list
                .implementation
                .execute(json!({ "kind": "worktree" }))
                .await
                .unwrap()
        )["total_matched"],
        0
    );

    // `outputs/` is reported after a deliverable lands in it; `work/` is cleared alone.
    let root = std::path::PathBuf::from(row["root_path"].as_str().unwrap());
    std::fs::write(root.join("outputs").join("plot.tsv"), "x\ty\n").unwrap();
    std::fs::write(root.join("work").join("cache.bin"), "c").unwrap();
    let outputs = parse_tool_json(
        &manage
            .implementation
            .execute(json!({ "action": "inspect_outputs", "workspace": id }))
            .await
            .unwrap(),
    );
    assert_eq!(
        outputs["outputs"]["entries"][0]["rel_path"],
        "outputs/plot.tsv"
    );
    assert_eq!(
        outputs["outputs"]["entries"][0]["sha256"],
        "2c2d61aa4b1b2e46cebc5507010bd5ca482763e103de850c8930b91ab4725788"
    );
    parse_tool_json(
        &manage
            .implementation
            .execute(json!({ "action": "clean_work", "workspace": id }))
            .await
            .unwrap(),
    );
    assert_eq!(std::fs::read_dir(root.join("work")).unwrap().count(), 0);
    assert!(root.join("outputs").join("plot.tsv").is_file());

    let removed = parse_tool_json(
        &manage
            .implementation
            .execute(json!({
                "action": "remove_mount",
                "workspace": id,
                "mount_alias_or_path": raw.path().canonicalize().unwrap().display().to_string()
            }))
            .await
            .unwrap(),
    );
    assert_eq!(removed["workspace"]["mounts"], json!([]));
    assert!(
        error_of(
            json!({ "action": "remove_mount", "workspace": id, "mount_alias_or_path": "raw" })
        )
        .await
        .contains("no mount")
    );

    let archived = parse_tool_json(
        &manage
            .implementation
            .execute(json!({ "action": "archive", "workspace": id }))
            .await
            .unwrap(),
    );
    assert_eq!(archived["workspace"]["archived"], true);
    let active = parse_tool_json(&list.implementation.execute(json!({})).await.unwrap());
    assert_eq!(active["total_matched"], 1);
    let all = parse_tool_json(
        &list
            .implementation
            .execute(json!({ "include_archived": true }))
            .await
            .unwrap(),
    );
    assert_eq!(all["total_matched"], 2);

    // Unknown actions and a missing workspace are reported, not ignored.
    assert!(
        error_of(json!({ "action": "explode" }))
            .await
            .contains("Unknown `action`")
    );
    assert!(
        error_of(json!({ "action": "clean_work", "workspace": "missing" }))
            .await
            .contains("not found")
    );
}

#[cfg(unix)]
#[tokio::test]
async fn acp_dispatch_in_a_managed_workspace_reports_its_layout_and_outputs() {
    let dir = tempfile::tempdir().unwrap();
    let storage = acp::AcpStorage::open_in_memory().await.unwrap();
    let manager = acp::AcpManager::new(storage, dir.path().to_path_buf(), None)
        .await
        .unwrap();

    // The harness answers the handshake, writes a deliverable into `outputs/`
    // and a scratch file into `work/`, then ends its turn.
    let script = r#"
        IFS= read -r init_line
        printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentInfo":{"name":"bio-mock","title":"Bio Mock","version":"1.0"},"agentCapabilities":{"sessionCapabilities":{"close":{}}},"authMethods":[]}}'
        IFS= read -r new_line
        printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"ext-ws-1"}}'
        IFS= read -r prompt_1
        printf 'gene\tlog2fc\n' > outputs/de.csv
        printf 'scratch\n' > work/tmp.txt
        printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"ext-ws-1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Done."}}}}'
        printf '%s\n' '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}'
    "#;
    let harness = manager
        .create_harness(&acp::HarnessInput {
            name: "Bio Runner".into(),
            preset: Some("codex".into()),
            command: "sh".into(),
            args: vec!["-c".into(), script.into()],
            env: BTreeMap::new(),
            env_remove: vec![],
            default_cwd: None,
            auth_method: None,
            permission_mode: Some(acp::PermissionMode::AutoAllowWorkspace),
            description: None,
            tags: vec![],
            attach_mcp: false,
            mcp_access: acp::McpAccessMode::ReadOnly,
            enabled: true,
        })
        .await
        .unwrap();

    let caller = "/root/researcher";
    let tools = acp_tools(Some(manager.clone()), caller);
    let dispatch = find_tool(&tools, "acp_dispatch");
    let manage = find_tool(&tools, "acp_manage_workspace");
    let list = find_tool(&tools, "acp_list_workspaces");
    let raw = tempfile::tempdir().unwrap();

    // 1. `workspace_name` creates the managed workspace and mounts are added to it.
    let workspace = manager
        .workspaces()
        .ensure_managed("Cohort B", "Cohort-B", None)
        .await
        .unwrap()
        .0;
    manage
        .implementation
        .execute(json!({
            "action": "add_mount",
            "workspace": workspace.id,
            "mount": {
                "path": raw.path().display().to_string(),
                "alias": "raw",
                "description": "Raw counts"
            }
        }))
        .await
        .unwrap();

    // 2. Dispatch by `workspace_id`: the session runs in its directory, is
    //    told the layout, and may read the mount but not change it unasked.
    let turn = parse_tool_json(
        &dispatch
            .implementation
            .execute(json!({
                "harness": "Bio Runner",
                "workspace_id": workspace.id,
                "task": "Differential expression."
            }))
            .await
            .unwrap(),
    );
    let session_id = turn["session_id"].as_str().unwrap().to_owned();
    assert_eq!(turn["workspace_id"], workspace.id.as_str());
    assert_eq!(turn["cwd"], workspace.root_path);
    assert_eq!(
        turn["produced_outputs"]["entries"][0]["rel_path"],
        "outputs/de.csv"
    );
    assert_eq!(turn["produced_outputs"]["entries"][0]["size"], 12);
    assert!(
        turn["produced_outputs"]["entries"][0]["sha256"]
            .as_str()
            .is_some_and(|d| d.len() == 64)
    );

    let session = manager.get_session(&session_id).await.unwrap().summary;
    let raw = raw.path().canonicalize().unwrap().display().to_string();
    assert_eq!(session.additional_dirs, [raw.as_str()]);
    assert_eq!(
        session.read_only_dirs,
        [format!("{}/inputs", workspace.root_path), raw.clone()]
    );
    assert_eq!(session.linked_skill_roots, Vec::<String>::new());

    // 3. `workspace_name` reuses the workspace of that name.
    let reused = parse_tool_json(
        &dispatch
            .implementation
            .execute(json!({
                "harness": harness.name,
                "workspace_name": "Cohort B",
                "task": "Continue."
            }))
            .await
            .unwrap(),
    );
    assert_eq!(reused["workspace_id"], workspace.id.as_str());
    let listed = parse_tool_json(&list.implementation.execute(json!({})).await.unwrap());
    assert_eq!(
        listed["total_matched"], 1,
        "one workspace serves both sessions"
    );
    assert_eq!(listed["workspaces"][0]["session_count"], 2);

    // 4. Two places to run in at once is not a choice the tool makes.
    let refused = dispatch
        .implementation
        .execute(json!({
            "harness": "Bio Runner",
            "workspace_id": workspace.id,
            "cwd": "/tmp",
            "task": "Ambiguous."
        }))
        .await
        .unwrap();
    assert!(
        refused.is_error.unwrap_or(false),
        "{}",
        refused.text_content()
    );

    manager.shutdown_all().await;
}

#[cfg(unix)]
#[tokio::test]
async fn acp_manage_workspace_registers_a_repository_and_derives_a_worktree() {
    let dir = tempfile::tempdir().unwrap();
    let storage = acp::AcpStorage::open_in_memory().await.unwrap();
    let manager = acp::AcpManager::new(storage, dir.path().to_path_buf(), None)
        .await
        .unwrap();
    let caller = "/root/researcher";
    let tools = acp_tools(Some(manager.clone()), caller);
    let manage = find_tool(&tools, "acp_manage_workspace");

    let repo = tempfile::tempdir().unwrap();
    init_repo(repo.path());

    let local = parse_tool_json(
        &manage
            .implementation
            .execute(json!({
                "action": "register_local",
                "root_path": repo.path().display().to_string()
            }))
            .await
            .unwrap(),
    );
    assert_eq!(local["workspace"]["kind"], "local");
    assert_eq!(
        local["workspace"]["name"],
        repo.path().file_name().unwrap().to_str().unwrap()
    );
    // Registering the same directory twice is refused.
    let again = manage
        .implementation
        .execute(json!({
            "action": "register_local",
            "root_path": repo.path().display().to_string()
        }))
        .await
        .unwrap();
    assert!(again.is_error.unwrap_or(false), "{}", again.text_content());

    // A workspace may be named by its root path instead of its id.
    let tree = parse_tool_json(
        &manage
            .implementation
            .execute(json!({
                "action": "create_worktree",
                "workspace": repo.path().display().to_string(),
                "branch": "feature/one"
            }))
            .await
            .unwrap(),
    );
    assert_eq!(tree["workspace"]["kind"], "worktree");
    assert_eq!(tree["workspace"]["git_branch"], "feature/one");
    assert_eq!(
        tree["workspace"]["parent_workspace_id"],
        local["workspace"]["id"]
    );
    assert!(
        std::path::Path::new(tree["workspace"]["root_path"].as_str().unwrap())
            .join("README.md")
            .is_file()
    );

    // Outputs are a managed workspace's; asking elsewhere is an error.
    let refused = manage
        .implementation
        .execute(json!({
            "action": "inspect_outputs",
            "workspace": local["workspace"]["id"]
        }))
        .await
        .unwrap();
    assert!(
        refused.is_error.unwrap_or(false),
        "{}",
        refused.text_content()
    );
}

#[tokio::test]
async fn acp_control_session_archives_and_unarchives_sessions() {
    let dir = tempfile::tempdir().unwrap();
    let storage = acp::AcpStorage::open_in_memory().await.unwrap();
    let manager = acp::AcpManager::new(storage, dir.path().to_path_buf(), None)
        .await
        .unwrap();
    let harness = manager
        .create_harness(&acp::HarnessInput {
            name: "Dummy".into(),
            preset: None,
            command: "true".into(),
            args: vec![],
            env: BTreeMap::new(),
            env_remove: vec![],
            default_cwd: Some(dir.path().display().to_string()),
            auth_method: None,
            permission_mode: Some(acp::PermissionMode::Ask),
            description: None,
            tags: vec![],
            attach_mcp: false,
            mcp_access: acp::McpAccessMode::ReadOnly,
            enabled: true,
        })
        .await
        .unwrap();
    let session = manager
        .create_session(acp::CreateSessionRequest {
            harness_id: harness.id,
            title: Some("Analysis".into()),
            cwd: Some(dir.path().display().to_string()),
            additional_dirs: vec![],
            permission_mode: None,
            attach_mcp: Some(false),
            mcp_access: None,
            created_by_agent: Some("/root/researcher".into()),
            wiki_entry_id: None,
            linked_skill_roots: vec![],
            standing_instructions: None,
            workspace_id: None,
            auto_start: false,
        })
        .await
        .unwrap();
    let tools = acp_tools(Some(manager.clone()), "/root/researcher");
    let list = find_tool(&tools, "acp_list_sessions");
    let control = find_tool(&tools, "acp_control_session");

    let archived = parse_tool_json(
        &control
            .implementation
            .execute(json!({ "session_id": session.summary.id, "action": "archive" }))
            .await
            .unwrap(),
    );
    assert_eq!(archived["summary"]["archived"], true);

    let active_only = parse_tool_json(&list.implementation.execute(json!({})).await.unwrap());
    assert_eq!(active_only["total_matched"], 0);

    let with_archived = parse_tool_json(
        &list
            .implementation
            .execute(json!({ "include_archived": true }))
            .await
            .unwrap(),
    );
    assert_eq!(with_archived["total_matched"], 1);
    assert_eq!(with_archived["sessions"][0]["archived"], true);

    let restored = parse_tool_json(
        &control
            .implementation
            .execute(json!({ "session_id": session.summary.id, "action": "unarchive" }))
            .await
            .unwrap(),
    );
    assert_eq!(restored["summary"]["archived"], false);

    let active_after = parse_tool_json(&list.implementation.execute(json!({})).await.unwrap());
    assert_eq!(active_after["total_matched"], 1);
}

#[tokio::test]
async fn acp_list_sessions_filters_by_workspace_worktree_family_and_excludes_self() {
    let dir = tempfile::tempdir().unwrap();
    let storage = acp::AcpStorage::open_in_memory().await.unwrap();
    let manager = acp::AcpManager::new(storage, dir.path().to_path_buf(), None)
        .await
        .unwrap();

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
    std::fs::write(repo_dir.path().join("README.md"), "workspace\n").unwrap();
    git(&["add", "README.md"]);
    git(&["commit", "-m", "initial"]);

    let parent_ws = manager
        .workspaces()
        .create(&acp::CreateWorkspaceInput {
            name: "Parent Repo".into(),
            kind: acp::WorkspaceKind::Local,
            root_path: Some(repo_dir.path().display().to_string()),
            mounts: vec![],
            default_harness_id: None,
            permission_mode: None,
            standing_instructions: None,
            wiki_entry_id: None,
            created_by_agent: None,
            tags: vec![],
            target_location_id: None,
            remote_root_path: None,
        })
        .await
        .unwrap();
    let worktree_ws = manager
        .workspaces()
        .create_worktree(
            &parent_ws.id,
            &acp::CreateWorktreeInput {
                branch: "agent/sibling".into(),
                base_branch: None,
                reuse_branch: false,
                name: Some("Sibling WT".into()),
            },
        )
        .await
        .unwrap();
    let unrelated_ws = manager
        .workspaces()
        .create(&acp::CreateWorkspaceInput {
            name: "Other WS".into(),
            kind: acp::WorkspaceKind::Managed,
            root_path: None,
            mounts: vec![],
            default_harness_id: None,
            permission_mode: None,
            standing_instructions: None,
            wiki_entry_id: None,
            created_by_agent: None,
            tags: vec![],
            target_location_id: None,
            remote_root_path: None,
        })
        .await
        .unwrap();

    let harness = manager
        .create_harness(&acp::HarnessInput {
            name: "Local".into(),
            preset: None,
            command: "true".into(),
            args: vec![],
            env: BTreeMap::new(),
            env_remove: vec![],
            default_cwd: None,
            auth_method: None,
            permission_mode: Some(acp::PermissionMode::Ask),
            description: None,
            tags: vec![],
            attach_mcp: false,
            mcp_access: acp::McpAccessMode::ReadOnly,
            enabled: true,
        })
        .await
        .unwrap();

    let make_session = |ws_id: &str, title: &str| {
        let manager = manager.clone();
        let harness_id = harness.id.clone();
        let ws_id = ws_id.to_string();
        let title = title.to_string();
        async move {
            manager
                .create_session(acp::CreateSessionRequest {
                    harness_id,
                    title: Some(title),
                    cwd: None,
                    additional_dirs: vec![],
                    permission_mode: None,
                    attach_mcp: Some(false),
                    mcp_access: None,
                    created_by_agent: None,
                    wiki_entry_id: None,
                    linked_skill_roots: vec![],
                    standing_instructions: None,
                    workspace_id: Some(ws_id),
                    auto_start: false,
                })
                .await
                .unwrap()
                .summary
                .id
        }
    };

    let s_self = make_session(&parent_ws.id, "Self").await;
    let s_peer = make_session(&parent_ws.id, "Peer").await;
    let s_wt = make_session(&worktree_ws.id, "Worktree Peer").await;
    let _s_other = make_session(&unrelated_ws.id, "Unrelated").await;

    let tools = acp_tools(Some(manager), "/root/researcher");
    let list = find_tool(&tools, "acp_list_sessions");

    let exact = parse_tool_json(
        &list
            .implementation
            .execute(json!({
                "workspace_id": parent_ws.id,
                "exclude_session_id": s_self,
            }))
            .await
            .unwrap(),
    );
    assert_eq!(exact["total_matched"], 1);
    assert_eq!(exact["sessions"][0]["id"], s_peer);

    let with_wt = parse_tool_json(
        &list
            .implementation
            .execute(json!({
                "workspace_id": worktree_ws.id,
                "include_worktrees": true,
                "exclude_session_id": s_wt,
            }))
            .await
            .unwrap(),
    );
    let mut ids: Vec<&str> = with_wt["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|s| s["id"].as_str())
        .collect();
    ids.sort();
    let mut expected = vec![s_self.as_str(), s_peer.as_str()];
    expected.sort();
    assert_eq!(ids, expected);

    let invalid = list
        .implementation
        .execute(json!({ "status": "bogus" }))
        .await
        .unwrap();
    assert_eq!(invalid.is_error, Some(true));
}
