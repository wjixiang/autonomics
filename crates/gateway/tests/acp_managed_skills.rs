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

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn bulk_adoption_merges_identical_copies_and_keeps_the_selected_version() {
    let gateway = start_mock_gateway_with_model(scripted_text_model_n("unused", 0)).await;
    let home = gateway.acp.home_dir();
    let create = |root: &str, name: &str, text: &str| {
        let folder = home.join(root).join(name);
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(
            folder.join("SKILL.md"),
            format!("---\nname: {name}\n---\n{text}\n"),
        )
        .unwrap();
        folder
    };
    let safe = create(".agents/skills", "batch-safe", "Safe");
    let stale = create(".agents/skills", "batch-stale", "Before");
    let race = create(".agents/skills", "batch-race", "Initially unique");
    let identical = create(".agents/skills", "batch-identical", "Same");
    let identical_copy = create(".claude/skills", "batch-identical", "Same");
    let first = create(".agents/skills", "batch-versions", "Same manifest");
    let second = create(".claude/skills", "batch-versions", "Same manifest");
    let second_copy = create(".copilot/skills", "batch-versions", "Same manifest");
    for (source, guide) in [
        (&first, "Original guide"),
        (&second, "Updated guide"),
        (&second_copy, "Updated guide"),
    ] {
        std::fs::create_dir_all(source.join("references")).unwrap();
        std::fs::write(source.join("references/guide.md"), guide).unwrap();
    }
    let unchanged_first = create(".agents/skills", "batch-undecided", "First");
    let unchanged_second = create(".claude/skills", "batch-undecided", "Second");
    let stale_first = create(".agents/skills", "batch-changed-version", "First");
    let stale_second = create(".claude/skills", "batch-changed-version", "Second");
    let endpoint = format!("http://{}/api/v1/acp/skills/managed/bulk", gateway.addr);
    let client = Client::new();
    let post = |suffix: &str| {
        client
            .post(format!("{endpoint}/{suffix}"))
            .bearer_auth(&gateway.token)
    };

    let preview = response(post("preview"), StatusCode::OK).await;
    let ready = preview["ready"].as_array().unwrap();
    assert_eq!(ready.len(), 4, "{preview}");
    assert!(
        preview["skipped"].as_array().unwrap().is_empty(),
        "{preview}"
    );
    let choices = preview["needs_choice"].as_array().unwrap();
    assert_eq!(choices.len(), 3, "{preview}");
    let group = |name: &str| choices.iter().find(|group| group["name"] == name).unwrap();
    let versions = group("batch-versions")["versions"].as_array().unwrap();
    assert_eq!(versions.len(), 2, "{versions:?}");
    for version in versions {
        let digest = version["digest"].as_str().unwrap();
        assert!(
            preview["manifest_previews"][digest]["text"]
                .as_str()
                .unwrap()
                .contains("Same manifest")
        );
    }
    let winner = versions
        .iter()
        .find(|version| version["source_paths"] == json!([second, second_copy]))
        .unwrap();
    assert!(!std::fs::symlink_metadata(&identical).unwrap().is_symlink());

    let invalid = response(
        post("apply").json(&json!({ "items": [{
            "group": group("batch-undecided"),
            "selected_digest": "absent",
        }] })),
        StatusCode::OK,
    )
    .await;
    assert_eq!(invalid["skipped"].as_array().unwrap().len(), 1, "{invalid}");

    let added_late = create(".agents/skills", "batch-late", "Not in the preview");
    let new_collision = create(".claude/skills", "batch-race", "New conflicting source");
    create(".agents/skills", "batch-stale", "Changed after preview");
    create(
        ".agents/skills",
        "batch-changed-version",
        "Changed after preview",
    );
    let mut items: Vec<_> = ready
        .iter()
        .map(|group| json!({ "group": group, "selected_digest": group["versions"][0]["digest"] }))
        .collect();
    items.push(json!({
        "group": group("batch-versions"),
        "selected_digest": winner["digest"],
    }));
    let changed_group = group("batch-changed-version");
    items.push(json!({
        "group": changed_group,
        "selected_digest": changed_group["versions"][1]["digest"],
    }));
    let applied = response(
        post("apply").json(&json!({ "items": items })),
        StatusCode::OK,
    )
    .await;
    let adopted = applied["adopted"].as_array().unwrap();
    assert_eq!(adopted.len(), 3, "{applied}");
    let canonical = |name: &str| {
        let record = adopted
            .iter()
            .find(|record| record["name"] == name)
            .unwrap();
        std::path::Path::new(record["canonical_path"].as_str().unwrap())
    };
    assert_eq!(std::fs::read_link(safe).unwrap(), canonical("batch-safe"));
    for source in [&identical, &identical_copy] {
        assert_eq!(
            std::fs::read_link(source).unwrap(),
            canonical("batch-identical")
        );
    }
    let selected = canonical("batch-versions");
    assert_eq!(
        std::fs::read_to_string(selected.join("references/guide.md")).unwrap(),
        "Updated guide"
    );
    for source in [&first, &second, &second_copy] {
        assert_eq!(std::fs::read_link(source).unwrap(), selected);
    }
    assert_eq!(applied["skipped"].as_array().unwrap().len(), 3, "{applied}");
    for unchanged in [
        &stale,
        &race,
        &added_late,
        &new_collision,
        &unchanged_first,
        &unchanged_second,
        &stale_first,
        &stale_second,
    ] {
        assert!(!std::fs::symlink_metadata(unchanged).unwrap().is_symlink());
    }
    let next = response(post("preview"), StatusCode::OK).await;
    for bucket in ["ready", "needs_choice"] {
        assert!(
            !next[bucket]
                .as_array()
                .unwrap()
                .iter()
                .any(|group| { adopted.iter().any(|record| record["name"] == group["name"]) }),
            "{next}"
        );
    }
    gateway.stop().await;
}
