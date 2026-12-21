use super::*;
use serde_json::json;

fn studio(dir: &TempDir) -> SkillManagement {
    let home = dir.path().canonicalize().unwrap();
    SkillManagement {
        ledger_dir: home.join("ledger"),
        root: home.join("managed"),
        home,
        provider_roots: BTreeMap::new(),
        harnesses: BTreeMap::new(),
    }
}

fn template(name: &str) -> StudioRequest {
    StudioRequest::Create {
        name: name.into(),
        description: Some("Compile research notes.".into()),
        from: None,
        revision: None,
    }
}

fn save(draft: &Draft, file: &str, content: Option<&str>) -> StudioRequest {
    StudioRequest::Save {
        name: draft.name.clone(),
        revision: draft.revision.clone(),
        file: file.into(),
        content: content.map(str::to_owned),
        executable: None,
    }
}

#[tokio::test]
async fn edits_are_versioned_and_exports_round_trip_through_archive_installation() {
    let tmp = tempfile::tempdir().unwrap();
    let ctx = studio(&tmp);
    let name = "research-notes";
    assert!(ctx.studio_list().unwrap().is_empty());
    let first = ctx.studio(template(name)).unwrap();
    assert!(first.errors.is_empty(), "{:?}", first.errors);
    assert!(ctx.studio(template(name)).is_err());
    assert_eq!(
        first.description.as_deref(),
        Some("Compile research notes.")
    );
    let manifest = format!(
        "{}\n[Guide](references/guide.md)\nUse `scripts/run.sh`.",
        first.manifest
    );
    let draft = ctx.studio(save(&first, MANIFEST, Some(&manifest))).unwrap();
    assert_eq!(draft.errors.len(), 2);
    assert!(ctx.studio_export(name, &draft.revision).is_err());
    assert!(ctx.studio_trial_path(name, &draft.revision).is_err());
    assert!(ctx.studio(save(&first, "LICENSE", Some("MIT"))).is_err());

    let draft = ctx
        .studio(save(
            &draft,
            "references/guide.md",
            Some("[Example](../assets/example%20input.txt)"),
        ))
        .unwrap();
    let draft = ctx
        .studio(save(&draft, "assets/example input.txt", Some("sample")))
        .unwrap();
    let draft = ctx
        .studio(StudioRequest::Save {
            name: name.into(),
            revision: draft.revision,
            file: "scripts/run.sh".into(),
            content: Some("echo ok".into()),
            executable: Some(true),
        })
        .unwrap();
    assert!(draft.errors.is_empty(), "{:?}", draft.errors);
    assert_eq!(draft.executable, ["scripts/run.sh"]);
    let trial_dir = ctx.studio_trial_path(name, &draft.revision).unwrap();
    fs::write(
        trial_dir.path().join(name).join(MANIFEST),
        "changed by agent",
    )
    .unwrap();
    let trial = Trial {
        revision: draft.revision.clone(),
        session_id: "session".into(),
        harness_id: "local".into(),
        task: "private task".into(),
        result: "private output".into(),
        created_at: now_rfc3339(),
    };
    let latest = ctx.studio(save(&draft, "LICENSE", Some("MIT"))).unwrap();
    let newest = ctx.studio_record_trial(name, trial.clone()).unwrap();
    assert_eq!(newest.revision, latest.revision);
    assert_eq!(newest.trials[0].revision, draft.revision);
    assert_eq!(newest.manifest, manifest);
    assert_eq!(newest.license.as_deref(), Some("LICENSE"));
    assert_eq!(ctx.studio_list().unwrap()[0].revision, latest.revision);

    let path = ctx.studio_package(name, &latest.revision).unwrap();
    assert_eq!(ctx.studio_package(name, &latest.revision).unwrap(), path);
    assert_eq!(
        ctx.studio_export(name, &latest.revision).unwrap(),
        fs::read(&path).unwrap()
    );
    assert!(ctx.studio_delete(name, &draft.revision).is_err());
    ctx.studio_delete(name, &latest.revision).unwrap();
    assert!(ctx.studio_list().unwrap().is_empty());
    let items = sources::resolve(SkillInstallSource::Archive { path })
        .await
        .unwrap();
    assert_eq!(items[0].name, name);
    assert_eq!(items[0].version.as_deref(), Some("0.1.0"));
    let output = tmp.path().join("output");
    sources::fetch(&items[0], &output).await.unwrap();
    assert_eq!(fs::read_to_string(output.join(MANIFEST)).unwrap(), manifest);
    assert_eq!(
        fs::read_to_string(output.join("assets/example input.txt")).unwrap(),
        "sample"
    );
    assert_eq!(
        walkdir::WalkDir::new(&output)
            .into_iter()
            .flatten()
            .filter(|f| f.file_type().is_file())
            .count(),
        latest.files.len()
    );
    #[cfg(unix)]
    assert_eq!(
        sources::executable_files(&output).unwrap(),
        ["scripts/run.sh"]
    );
    ctx.studio(template(name)).unwrap();
    assert!(ctx.studio_record_trial(name, trial).is_err());
}

#[test]
fn draft_edits_respect_package_paths_and_require_explicit_deletion() {
    let tmp = tempfile::tempdir().unwrap();
    let ctx = studio(&tmp);
    for name in ["../bad", "bad-", "a--b", "CON", "localdir/foo"] {
        assert!(ctx.studio(template(name)).is_err());
    }
    let draft = ctx.studio(template("test")).unwrap();
    for path in [
        "../test",
        "/test",
        "a/../b",
        "con.txt",
        "a\\b",
        "skill.md",
        "SKILL.md/nested",
    ] {
        assert!(ctx.studio(save(&draft, path, Some("a"))).is_err(), "{path}");
    }
    assert!(ctx.studio(save(&draft, MANIFEST, None)).is_err());
    let draft = ctx.studio(save(&draft, "notes", Some("text"))).unwrap();
    let mut request =
        json!({"action":"save", "name":"test","revision":draft.revision,"file":"notes"});
    assert!(serde_json::from_value::<StudioRequest>(request.clone()).is_err());
    request["content"] = serde_json::Value::Null;
    let request = serde_json::from_value(request).unwrap();
    let after = ctx.studio(request).unwrap();
    assert_eq!(after.file, MANIFEST);
    assert_eq!(after.files, [MANIFEST]);
}

#[test]
fn validation_allows_incomplete_drafts_but_blocks_unsafe_exports() {
    let tmp = tempfile::tempdir().unwrap();
    let ctx = studio(&tmp);
    let mut draft = ctx.studio(template("test")).unwrap();
    for problem in [
        "---\nname: test\ndescription: [invalid\n---\n# Hello",
        "---\nname: other\ndescription: fine\n---\n# Hello",
        "---\nname: test\n---\n# Hello",
        "---\nname: test\ndescription: fine\n---\n",
        "---\nname: test\ndescription: fine\n---\n[go](%2e%2e/outside)",
        "---\nname: test\ndescription: fine\n---\n[go](file:///outside)",
    ] {
        draft = ctx.studio(save(&draft, MANIFEST, Some(problem))).unwrap();
        assert!(!draft.errors.is_empty(), "{problem}");
        assert!(ctx.studio_package("test", &draft.revision).is_err());
    }
    for path in [
        "secrets.json",
        "scripts/.env",
        "assets/private.pem",
        ".ssh/config",
        "auth.json",
    ] {
        assert!(validate_shareable_file(path, b"").is_err());
    }
    for content in [
        "API_KEY=unwanted",
        "export AWS_SECRET_ACCESS_KEY=unwanted",
        "[private](https://user:unwanted@example.org/secret)",
        "https://example.org/secret?access_token=unwanted",
        "{\"password\":\"unwanted\"}",
        "/home/test/file",
        "-----BEGIN OPENSSH PRIVATE KEY-----",
    ] {
        let error = validate_shareable_file("notes", content.as_bytes()).unwrap_err();
        assert!(!error.to_string().contains("unwanted"));
    }
    for content in [
        "API_KEY=$API_KEY",
        "Authorization: Bearer $MY_TOKEN",
        "token = os.getenv('TOKEN')",
        "secret: <placeholder>",
    ] {
        validate_shareable_file("config.example", content.as_bytes()).unwrap();
    }
}

#[test]
fn forks_preserve_upstream_metadata_and_binary_assets_without_modifying_the_source() {
    let tmp = tempfile::tempdir().unwrap();
    let ctx = studio(&tmp);
    let source = ctx.root.join("original");
    fs::create_dir_all(&source).unwrap();
    let text = "---\nname: original\ndescription: Demo\nmetadata:\n  version: '1.2'\nlicense: MIT\n---\n# Original";
    fs::write(source.join(MANIFEST), text).unwrap();
    fs::write(source.join("binary"), [0u8, 255]).unwrap();
    let mut ledger = read_ledger(&ctx.ledger_dir).unwrap();
    let row = ManagedSkillInstall {
        name: "original".into(),
        scope: SkillScope::Global,
        destination_identity: SkillScope::Global.identity(&ctx.home),
        canonical_path: source.clone(),
        placements: vec![],
        digest: digest_tree(&source, false, &SKILL_TREE_LIMITS)
            .unwrap()
            .digest,
        description: None,
        source: SkillInstallSource::GitHub {
            repo: "owner/repo".into(),
            path: Some("skills/original_name".into()),
            reference: None,
        },
        installed_at: now_rfc3339(),
        operation_id: "revision".into(),
    };
    ledger.library.insert(row.name.clone(), serde_json::from_value(json!({
        "id":"test","current":{"id":"test","source":row.source,"commit":"0123456789abcdef","version":"1.2","digest":row.digest,"executable":[]},
        "pinned":false,"muted":false,"copies":false
    })).unwrap());
    ledger.installs.push(row);
    write_ledger(&ctx.ledger_dir, &ledger).unwrap();
    let fork = |name: &str, revision: &str| StudioRequest::Create {
        name: name.into(),
        description: None,
        from: Some("original".into()),
        revision: Some(revision.into()),
    };
    assert!(ctx.studio(fork("original", "revision")).is_err());
    assert!(ctx.studio(fork("new-name", "stale")).is_err());
    let draft = ctx.studio(fork("new-name", "revision")).unwrap();
    assert!(draft.errors.is_empty(), "{:?}", draft.errors);
    assert_eq!(draft.license.as_deref(), Some("MIT"));
    let upstream = draft.upstream.as_ref().unwrap();
    assert_eq!(upstream.name, "original");
    assert!(!upstream.modified);
    assert_eq!(upstream.version.as_deref(), Some("1.2"));
    for key in [
        "name: new-name",
        "upstream-license: MIT",
        "owner/repo",
        "skills/original_name",
        "0123456789abcdef",
    ] {
        assert!(draft.manifest.contains(key), "{key}: {}", draft.manifest);
    }
    assert!(!draft.manifest.contains(&ctx.home.display().to_string()));
    let binary = ctx
        .studio(StudioRequest::Open {
            name: draft.name.clone(),
            file: Some("binary".into()),
        })
        .unwrap();
    assert!(binary.content.is_none());
    let copy = ctx.studio_trial_path(&draft.name, &draft.revision).unwrap();
    assert_eq!(
        fs::read(copy.path().join(&draft.name).join("binary")).unwrap(),
        [0u8, 255]
    );
    assert_eq!(fs::read_to_string(source.join(MANIFEST)).unwrap(), text);
    fs::write(source.join("local.txt"), "local changes").unwrap();
    let local = ctx.studio(fork("with-edits", "revision")).unwrap();
    assert!(local.upstream.as_ref().unwrap().modified);
    assert!(local.manifest.contains("upstream-modified:"));
    assert!(local.files.iter().any(|f| f == "local.txt"));
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(source.join(MANIFEST), source.join("link")).unwrap();
        assert!(ctx.studio(fork("another", "revision")).is_err());
    }
}

#[cfg(unix)]
#[test]
fn storage_refuses_symlinks_overlapping_roots_and_foreign_packages() {
    use std::os::unix::fs::symlink;
    let tmp = tempfile::tempdir().unwrap();
    let mut ctx = studio(&tmp);
    let root = ctx.ledger_dir.join("studio");
    let target = tmp.path().join("outside");
    fs::create_dir_all(&ctx.ledger_dir).unwrap();
    fs::create_dir_all(&target).unwrap();
    symlink(&target, &root).unwrap();
    assert!(ctx.studio(template("test")).is_err());
    assert!(fs::read_dir(&target).unwrap().next().is_none());
    fs::remove_file(&root).unwrap();
    let draft = ctx.studio(template("test")).unwrap();
    let archive = ctx.studio_package("test", &draft.revision).unwrap();
    fs::write(&archive, "foreign bytes").unwrap();
    assert!(ctx.studio_package("test", &draft.revision).is_err());
    assert_eq!(fs::read_to_string(&archive).unwrap(), "foreign bytes");
    let file = root.join("test.json");
    fs::rename(&file, target.join("test.json")).unwrap();
    symlink(target.join("test.json"), &file).unwrap();
    assert!(ctx.studio(save(&draft, "notes", Some("modified"))).is_err());
    assert!(ctx.studio_delete("test", &draft.revision).is_err());
    assert!(file.is_symlink());
    ctx.root = ctx.ledger_dir.clone();
    assert!(ctx.studio(template("other")).is_err());
}
