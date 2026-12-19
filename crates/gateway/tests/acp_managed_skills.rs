//! End-to-end coverage of taking over a scanned skill and linking it to harnesses.

#![cfg(unix)]

use gateway::testing::{scripted_text_model_n, start_mock_gateway_with_model};
use reqwest::{Client, RequestBuilder, StatusCode};
use serde_json::{Value, json};

async fn response(request: RequestBuilder, expected: StatusCode) -> Value {
    let response = request.send().await.unwrap();
    let status = response.status();
    let body = response.text().await.unwrap();
    assert_eq!(status, expected, "{body}");
    serde_json::from_str(&body).unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn adopted_skill_has_one_editable_source_for_all_harnesses() {
    let gateway = start_mock_gateway_with_model(scripted_text_model_n("unused", 0)).await;
    let home = gateway.acp.home_dir();
    let original = home.join(".claude/skills/field-notes");
    let shared = home.join(".agents/skills/field-notes");
    let grok = home.join(".grok/skills/field-notes");
    let doc = "---\nname: field-notes\ndescription: Field notes\n---\nInitial text.\n";
    std::fs::create_dir_all(original.join("references")).unwrap();
    std::fs::write(original.join("SKILL.md"), doc).unwrap();
    std::fs::write(original.join("references/guide.md"), "Guide").unwrap();

    let base = format!("http://{}/api/v1/acp/skills", gateway.addr);
    let client = Client::new();
    let post = |suffix: &str| {
        client
            .post(format!("{base}{suffix}"))
            .bearer_auth(&gateway.token)
    };
    let scan = response(
        client
            .get(format!("{base}?refresh=true"))
            .bearer_auth(&gateway.token),
        StatusCode::OK,
    )
    .await;
    let skill = scan["skills"]
        .as_array()
        .unwrap()
        .iter()
        .find(|skill| skill["name"] == "field-notes")
        .unwrap();
    let target = json!({ "kind": "discovered", "id": skill["id"] });
    let preview = |target: &Value, providers: Value| {
        post("/managed/preview").json(&json!({ "target": target, "providers": providers }))
    };
    let apply = |target: &Value, providers: Value, preview: &Value| {
        post("/managed/apply")
            .json(&json!({ "target": target, "providers": providers, "preview": preview }))
    };

    // An independent same-name skill in a requested harness is never displaced.
    std::fs::create_dir_all(&shared).unwrap();
    std::fs::write(shared.join("SKILL.md"), "Independent package").unwrap();
    let blocked = response(preview(&target, json!(["codex"])), StatusCode::OK).await;
    assert!(!blocked["conflicts"].as_array().unwrap().is_empty());
    response(
        apply(&target, json!(["codex"]), &blocked),
        StatusCode::CONFLICT,
    )
    .await;
    assert_eq!(
        std::fs::read_to_string(shared.join("SKILL.md")).unwrap(),
        "Independent package"
    );
    std::fs::remove_dir_all(&shared).unwrap();
    std::os::unix::fs::symlink(&original, &shared).unwrap();

    let plan = response(preview(&target, json!(["codex", "gemini"])), StatusCode::OK).await;
    assert!(plan["conflicts"].as_array().unwrap().is_empty(), "{plan}");
    let canonical = std::path::Path::new(plan["canonical_path"].as_str().unwrap());
    assert!(!canonical.exists());
    assert!(!std::fs::symlink_metadata(&original).unwrap().is_symlink());

    std::fs::write(original.join("SKILL.md"), format!("{doc}\nNew text.")).unwrap();
    response(
        apply(&target, json!(["codex", "gemini"]), &plan),
        StatusCode::CONFLICT,
    )
    .await;
    assert!(!canonical.exists());
    assert_eq!(std::fs::read_link(&shared).unwrap(), original);

    let plan = response(preview(&target, json!(["codex", "gemini"])), StatusCode::OK).await;
    let adopted = response(
        apply(&target, json!(["codex", "gemini"]), &plan),
        StatusCode::OK,
    )
    .await;
    assert_eq!(adopted["source"]["adopted"]["former_path"], json!(original));
    assert_eq!(std::fs::read_link(&original).unwrap(), canonical);
    assert_eq!(std::fs::read_link(&shared).unwrap(), canonical);
    assert_eq!(
        std::fs::read_to_string(shared.join("references/guide.md")).unwrap(),
        "Guide"
    );

    // Content is edited only in the canonical folder. Adding another harness reuses it.
    std::fs::write(
        canonical.join("SKILL.md"),
        format!("{doc}\nCanonical edit."),
    )
    .unwrap();
    let target = json!({ "kind": "managed", "name": "field-notes" });
    let plan = response(preview(&target, json!(["grok"])), StatusCode::OK).await;
    response(apply(&target, json!(["grok"]), &plan), StatusCode::OK).await;
    assert_eq!(std::fs::read_link(&grok).unwrap(), canonical);
    for alias in [&original, &shared, &grok] {
        assert!(
            std::fs::read_to_string(alias.join("SKILL.md"))
                .unwrap()
                .contains("Canonical edit.")
        );
    }

    let scan = response(
        client
            .get(format!("{base}?refresh=true"))
            .bearer_auth(&gateway.token),
        StatusCode::OK,
    )
    .await;
    let matching: Vec<_> = scan["skills"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|skill| skill["name"] == "field-notes")
        .collect();
    assert_eq!(matching.len(), 1);
    assert_eq!(matching[0]["canonical_directory_path"], json!(canonical));
    response(
        post("/uninstall").json(&json!({"name":"field-notes"})),
        StatusCode::CONFLICT,
    )
    .await;
    assert!(canonical.join("SKILL.md").is_file());
    gateway.stop().await;
}
