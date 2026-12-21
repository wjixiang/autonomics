//! Follow a file read from an ACP adapter through the history and mute APIs.
#![cfg(unix)]

use acp::skills::SkillInstallSource;
use acp::skills::install::library::project::ExportSelection;
use gateway::testing::start_test_gateway;
use reqwest::Client;
use serde_json::{Value, json};
use std::{fs, time::Duration};

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn only_exact_unchanged_reads_have_versions_and_muting_preserves_explicit_calls() {
    let gateway = start_test_gateway().await;
    let manager = &gateway.acp;
    let home = manager.home_dir();
    let source = tempfile::tempdir().unwrap();
    let install = async |version: &str| {
        fs::write(
            source.path().join("SKILL.md"),
            format!("---\nname: evidence-demo\ndescription: Collect notes in an outline.\nmetadata:\n  version: '{version}'\n---\n"),
        ).unwrap();
        manager
            .install_skill(
                SkillInstallSource::LocalDir {
                    path: source.path().into(),
                },
                vec!["codex".into()],
                false,
                Default::default(),
            )
            .await
            .unwrap();
    };
    install("1.1").await;

    let script = r#"
        read -r line
        printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{}}}'
        read -r line
        printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"evidence"}}'
        for id in 3 4 5 6; do
            IFS= read -r line || exit 1
            if [ "$id" != 4 ]; then
                printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"evidence","update":{"sessionUpdate":"tool_call","toolCallId":"read-%s","kind":"read","status":"completed","locations":[{"path":"%s/.agents/skills/evidence-demo/SKILL.md"}]}}}\n' "$id" "$HOME"
            fi
            printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\n' "$id"
        done
        read -r line
    "#;
    let harness = manager
        .create_harness(
            &serde_json::from_value(json!({
                "name":"History adapter", "command":"sh", "args":["-c",script], "preset":"codex",
                "env":{"HOME":home}, "env_remove":["CODEX_HOME"], "attach_mcp":false
            }))
            .unwrap(),
        )
        .await
        .unwrap();
    let session = manager
        .create_session(
            serde_json::from_value(json!({
                "title":"Example", "harness_id":harness.id, "cwd": source.path(), "attach_mcp":false
            }))
            .unwrap(),
        )
        .await
        .unwrap();
    let id = session.summary.id;
    let base = format!("http://{}/api/v1/acp", gateway.addr);
    let client = Client::new();
    let history = || async {
        client
            .get(format!(
                "{base}/skills/history?name=evidence-demo&session_id={id}"
            ))
            .bearer_auth(&gateway.token)
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json::<Vec<Value>>()
            .await
            .unwrap()
    };
    let send = async |task: &str| {
        let turn = manager.send_prompt_tracked(&id, task.into()).await.unwrap();
        tokio::time::timeout(Duration::from_secs(10), turn.outcome)
            .await
            .unwrap()
            .unwrap();
    };
    send("Use evidence-demo").await;
    let initial = history().await;
    assert_eq!(initial.len(), 1, "{initial:?}");
    assert_eq!(initial[0]["version"], "1.1", "{initial:?}");
    assert!(initial[0]["digest"].is_string());
    assert_eq!(initial[0]["read"], true);
    assert_eq!(initial[0]["recommended"], true);
    assert_eq!(initial[0]["scanned"], true);
    assert_eq!(initial[0]["reported"], false);

    let export = async |turn_id: Option<&str>| {
        manager
            .export_skill_lock(ExportSelection {
                session_id: Some(id.clone()),
                turn_id: turn_id.map(str::to_owned),
                names: None,
            })
            .await
    };
    install("1.2").await;
    let original = export(None).await.unwrap();
    assert_eq!(original.skills[0].version.as_deref(), Some("1.1"));
    assert_eq!(original.skills[0].digest, initial[0]["digest"]);
    assert!(
        !json!(original)
            .to_string()
            .contains(&home.display().to_string())
    );

    let url = format!("{base}/sessions/{id}/skills/evidence-demo");
    client
        .put(&url)
        .bearer_auth(&gateway.token)
        .json(&json!({"muted":true}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    send("Use evidence-demo").await;
    assert_eq!(history().await.len(), 1);
    send("$evidence-demo").await;
    let both = history().await;
    assert_eq!(both.len(), 2);
    assert!(export(None).await.is_err());
    assert_eq!(export(both[1]["turn_id"].as_str()).await.unwrap(), original);
    let updated = export(both[0]["turn_id"].as_str()).await.unwrap();
    assert_eq!(updated.skills[0].version.as_deref(), Some("1.2"));
    assert_ne!(original.skills[0].digest, updated.skills[0].digest);
    fs::write(
        home.join(".agents/skills/evidence-demo/SKILL.md"),
        "local changes",
    )
    .unwrap();
    send("$evidence-demo").await;
    let revised = history().await;
    assert_eq!(revised.len(), 3, "{revised:?}");
    assert_eq!(revised[0]["explicit"], true);
    assert_eq!(revised[0]["read"], true);
    assert!(revised[0]["digest"].is_null());
    assert_eq!(revised[2]["digest"], initial[0]["digest"]);
    assert!(revised.iter().all(|event| event["muted"] == true));
    client
        .put(&url)
        .bearer_auth(&gateway.token)
        .json(&json!({"muted":false}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    assert!(history().await.iter().all(|event| event["muted"] == false));
    gateway.stop().await;
}
