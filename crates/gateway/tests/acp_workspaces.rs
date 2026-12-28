//! Integration tests for the ACP workspace REST API: the workspace CRUD, the
//! file panel's reads and light writes, and the boundaries both keep.

#![cfg(unix)]

use std::path::Path;
use std::process::Command;

use eventsource_stream::Eventsource;
use futures::StreamExt;
use gateway::testing::start_test_gateway;
use reqwest::StatusCode;
use serde_json::{Value, json};

/// A client and its base URL, with `send` that fails the test on an error status.
struct Api {
    http: reqwest::Client,
    base: String,
    auth: String,
}

impl Api {
    fn url(&self, path: &str) -> String {
        format!("{}/api/v1{path}", self.base)
    }

    fn request(&self, method: reqwest::Method, path: impl AsRef<str>) -> reqwest::RequestBuilder {
        self.http
            .request(method, self.url(path.as_ref()))
            .header("Authorization", &self.auth)
    }

    async fn ok(&self, method: reqwest::Method, path: impl AsRef<str>) -> Value {
        let path = path.as_ref().to_owned();
        let response = self.request(method.clone(), &path).send().await.unwrap();
        let status = response.status();
        let body = response.text().await.unwrap();
        assert!(
            status.is_success(),
            "{method} {path} returned {status}: {body}"
        );
        serde_json::from_str(&body).unwrap_or(Value::Null)
    }

    async fn status(&self, method: reqwest::Method, path: impl AsRef<str>) -> (StatusCode, Value) {
        let response = self.request(method, path).send().await.unwrap();
        let status = response.status();
        let text = response.text().await.unwrap();
        let body = serde_json::from_str(&text).unwrap_or(Value::Null);
        (status, body)
    }
}

impl Api {
    async fn upload(
        &self,
        base: &str,
        path: &str,
        body: &'static [u8],
        overwrite: bool,
    ) -> reqwest::Response {
        self.request(
            reqwest::Method::POST,
            format!("{base}/files/upload?path={path}&overwrite={overwrite}"),
        )
        .body(body.to_vec())
        .send()
        .await
        .unwrap()
    }

    async fn rename(&self, base: &str, from: &str, to: &str, overwrite: bool) -> reqwest::Response {
        self.request(reqwest::Method::POST, format!("{base}/files/rename"))
            .json(&json!({ "from": from, "to": to, "overwrite": overwrite }))
            .send()
            .await
            .unwrap()
    }
}

fn data_dir(daemon: &gateway::testing::TestGateway) -> std::path::PathBuf {
    daemon
        .acp
        .workspaces()
        .workspaces_dir()
        .parent()
        .unwrap()
        .to_path_buf()
}

/// Configure a repository enough for commits and worktrees.
fn init_repo(repo: &Path) {
    let git = |args: &[&str]| {
        let out = Command::new("git")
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

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn workspaces_are_created_listed_and_changed_over_rest() {
    let daemon = start_test_gateway().await;
    let api = Api {
        http: reqwest::Client::new(),
        base: format!("http://{}", daemon.addr),
        auth: format!("Bearer {}", daemon.token),
    };

    let (status, body) = api.status(reqwest::Method::POST, "/acp/workspaces").await;
    // axum answers a JSON route called without a JSON body with 415.
    assert_eq!(status, StatusCode::UNSUPPORTED_MEDIA_TYPE, "{body}");

    let ws = api
        .request(reqwest::Method::POST, "/acp/workspaces")
        .json(&json!({ "name": "QC report", "tags": ["dry-run"] }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(ws["kind"], "managed");
    let root = Path::new(ws["root_path"].as_str().unwrap());
    assert_eq!(root, data_dir(&daemon).join("workspaces").join("QC-report"));
    let id = ws["id"].as_str().unwrap().to_owned();

    let listed: Vec<Value> = api
        .ok(reqwest::Method::GET, "/acp/workspaces")
        .await
        .as_array()
        .unwrap()
        .clone();
    let row = listed.iter().find(|w| w["id"] == id).expect("listed");
    assert_eq!(row["session_count"], 0);
    assert_eq!(row["root_path"], ws["root_path"]);

    let updated = api
        .request(reqwest::Method::PATCH, format!("/acp/workspaces/{id}"))
        .json(&json!({ "name": "QC report v2", "pinned": true, "standing_instructions": "Keep notes in work/." }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(updated["name"], "QC report v2");
    assert_eq!(updated["pinned"], true);
    assert_eq!(
        updated["root_path"], ws["root_path"],
        "the directory keeps its name"
    );

    let (status, _) = api
        .status(
            reqwest::Method::GET,
            "/acp/workspaces/00000000-0000-0000-0000-000000000000",
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // An archived workspace leaves the default listing and keeps its files.
    std::fs::write(root.join("outputs").join("plot.png"), "png").unwrap();
    let archived = api
        .request(reqwest::Method::PATCH, format!("/acp/workspaces/{id}"))
        .json(&json!({ "archived": true }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(archived["archived"], true);
    let active: Vec<Value> = api
        .ok(reqwest::Method::GET, "/acp/workspaces")
        .await
        .as_array()
        .unwrap()
        .clone();
    assert!(active.is_empty());
    let all: Vec<Value> = api
        .ok(
            reqwest::Method::GET,
            "/acp/workspaces?include_archived=true",
        )
        .await
        .as_array()
        .unwrap()
        .clone();
    assert_eq!(all.len(), 1);

    // The directory is removed only when asked for.
    let (status, _) = api
        .status(reqwest::Method::DELETE, &format!("/acp/workspaces/{id}"))
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert!(root.join("outputs/plot.png").is_file());
    let (status, _) = api
        .status(reqwest::Method::GET, &format!("/acp/workspaces/{id}"))
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    daemon.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_file_panel_reads_writes_and_keeps_to_the_workspace() {
    let daemon = start_test_gateway().await;
    let api = Api {
        http: reqwest::Client::new(),
        base: format!("http://{}", daemon.addr),
        auth: format!("Bearer {}", daemon.token),
    };
    let ws = api
        .request(reqwest::Method::POST, "/acp/workspaces")
        .json(&json!({ "name": "Project" }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    let id = ws["id"].as_str().unwrap().to_owned();
    let base = format!("/acp/workspaces/{id}");
    let root = Path::new(ws["root_path"].as_str().unwrap());

    // Read-only mount: a link under inputs/, listed but never writable.
    let raw = tempfile::tempdir().unwrap();
    std::fs::write(raw.path().join("raw.tsv"), "sample\n").unwrap();
    api.request(reqwest::Method::PATCH, &base)
        .json(&json!({ "mounts": [{ "path": raw.path().display().to_string(), "description": "Raw reads" }] }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();

    let files = |path: &str| {
        format!(
            "{base}/files{}",
            if path.is_empty() {
                String::new()
            } else {
                format!("?path={path}")
            }
        )
    };
    let listing: Vec<Value> = api
        .ok(reqwest::Method::GET, &files(""))
        .await
        .as_array()
        .unwrap()
        .clone();
    let writable = |name: &str| {
        listing
            .iter()
            .find(|e| e["path"] == name)
            .unwrap_or_else(|| panic!("{name} is listed: {listing:?}"))
    };
    assert_eq!(writable("inputs")["writable"], false);
    assert_eq!(writable("inputs")["is_dir"], true);
    assert_eq!(writable("outputs")["writable"], true);
    assert_eq!(writable("AUTONOMICS_MANIFEST.json")["writable"], false);
    assert_eq!(writable("work")["writable"], true);

    // Upload, list, download.
    let created = api
        .upload(&base, "outputs/a.txt", b"hello", false)
        .await
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(created["len"], 5);
    assert_eq!(created["writable"], true);
    let refused = api.upload(&base, "outputs/a.txt", b"no", false).await;
    assert_eq!(refused.status(), StatusCode::CONFLICT);
    assert_eq!(
        refused.json::<Value>().await.unwrap()["code"],
        "already_exists"
    );
    api.upload(&base, "outputs/a.txt", b"replaced", true)
        .await
        .error_for_status()
        .unwrap();
    assert_eq!(
        std::fs::read(root.join("outputs/a.txt")).unwrap(),
        b"replaced"
    );
    api.upload(&base, "outputs/run-1/deep.txt", b"deep", false)
        .await
        .error_for_status()
        .unwrap();

    let matches = api
        .ok(reqwest::Method::GET, &format!("{base}/files?search=RUN-1"))
        .await;
    let matches = matches.as_array().unwrap();
    assert_eq!(matches.len(), 2, "{matches:?}");
    assert_eq!(matches[0]["path"], "outputs/run-1");
    assert_eq!(matches[0]["is_dir"], true);
    assert_eq!(matches[1]["path"], "outputs/run-1/deep.txt");
    assert_eq!(matches[1]["is_dir"], false);

    let inside: Vec<Value> = api
        .ok(reqwest::Method::GET, &files("outputs"))
        .await
        .as_array()
        .unwrap()
        .clone();
    assert_eq!(inside.len(), 2, "{inside:?}");
    let response = api
        .request(
            reqwest::Method::GET,
            format!("{base}/file?path=outputs%2Fa.txt"),
        )
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    assert_eq!(
        response.headers()["content-type"],
        "text/plain; charset=utf-8"
    );
    assert_eq!(&response.bytes().await.unwrap()[..], b"replaced");

    // Directory operations.
    let (status, _) = api
        .status(reqwest::Method::POST, &format!("{base}/dirs"))
        .await;
    assert_eq!(
        status,
        StatusCode::UNSUPPORTED_MEDIA_TYPE,
        "a body is required"
    );
    let made = api
        .request(reqwest::Method::POST, format!("{base}/dirs"))
        .json(&json!({ "path": "outputs/notes" }))
        .send()
        .await
        .unwrap();
    assert_eq!(made.status(), StatusCode::NO_CONTENT);
    assert!(root.join("outputs/notes").is_dir());
    let refused = api
        .request(reqwest::Method::POST, format!("{base}/dirs"))
        .json(&json!({ "path": "inputs/raw" }))
        .send()
        .await
        .unwrap();
    assert_eq!(refused.status(), StatusCode::FORBIDDEN);
    let body: Value = refused.json().await.unwrap();
    assert_eq!(body["code"], "protected_path", "{body}");

    api.rename(
        &base,
        "outputs/run-1/deep.txt",
        "outputs/notes/deep.txt",
        false,
    )
    .await
    .error_for_status()
    .unwrap();
    assert!(root.join("outputs/notes/deep.txt").is_file());
    api.rename(&base, "outputs/a.txt", "outputs/notes/deep.txt", false)
        .await
        .error_for_status()
        .unwrap_err();
    api.request(reqwest::Method::POST, format!("{base}/files/rename"))
        .json(
            &json!({ "from": "outputs/a.txt", "to": "outputs/notes/deep.txt", "overwrite": true }),
        )
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    assert_eq!(
        std::fs::read(root.join("outputs/notes/deep.txt")).unwrap(),
        b"replaced"
    );

    for (to, expected) in [
        ("work/duplicate", StatusCode::NO_CONTENT),
        ("work/duplicate", StatusCode::CONFLICT),
        ("inputs/duplicate", StatusCode::FORBIDDEN),
    ] {
        let response = api
            .request(reqwest::Method::POST, format!("{base}/files/copy"))
            .json(&json!({ "from": "outputs/notes", "to": to }))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), expected);
    }
    assert_eq!(
        std::fs::read(root.join("work/duplicate/deep.txt")).unwrap(),
        b"replaced"
    );

    std::fs::write(root.join("work/book.xlsx"), [0, 255]).unwrap();
    let save_binary = || {
        api.request(
            reqwest::Method::PUT,
            format!("{base}/file/binary?path=work%2Fbook.xlsx&original_size=2"),
        )
        .body(vec![0u8, 255, 1, 0, 128])
        .send()
    };
    assert_eq!(
        save_binary().await.unwrap().status(),
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        save_binary().await.unwrap().status(),
        StatusCode::PRECONDITION_FAILED
    );
    assert_eq!(
        std::fs::read(root.join("work/book.xlsx")).unwrap(),
        [1, 0, 128]
    );
    std::fs::remove_file(root.join("work/book.xlsx")).unwrap();

    // Saving text is conditional and cannot create a deleted file or edit a protected file.
    let edit = |path: &str, original: &str, text: &str| {
        api.request(reqwest::Method::PUT, format!("{base}/file?path={path}"))
            .json(&json!({ "original": original, "text": text }))
            .send()
    };
    std::fs::write(root.join("work/draft.txt"), "original\r\n").unwrap();
    assert_eq!(
        edit("work/draft.txt", "original\r\n", "saved\r\n")
            .await
            .unwrap()
            .status(),
        StatusCode::NO_CONTENT
    );
    std::fs::write(root.join("work/draft.txt"), "agent's changes").unwrap();
    assert_eq!(
        edit("work/draft.txt", "saved\r\n", "stale draft")
            .await
            .unwrap()
            .status(),
        StatusCode::PRECONDITION_FAILED
    );
    assert_eq!(
        std::fs::read_to_string(root.join("work/draft.txt")).unwrap(),
        "agent's changes"
    );
    assert_eq!(
        edit("work/deleted.txt", "", "draft")
            .await
            .unwrap()
            .status(),
        StatusCode::PRECONDITION_FAILED
    );
    assert_eq!(
        edit("AUTONOMICS_MANIFEST.json", "", "draft")
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );

    // A non-empty directory needs `recursive`; an empty one does not.
    let (status, body) = api
        .status(
            reqwest::Method::DELETE,
            &format!("{base}/files?path=outputs%2Fnotes"),
        )
        .await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["code"], "not_empty");
    api.ok(
        reqwest::Method::DELETE,
        &format!("{base}/files?path=outputs%2Frun-1"),
    )
    .await;
    assert!(!root.join("outputs/run-1").exists());
    api.ok(
        reqwest::Method::DELETE,
        &format!("{base}/files?path=outputs%2Fnotes&recursive=true"),
    )
    .await;
    assert!(!root.join("outputs/notes").exists());

    // Protected paths and escapes are refused, each with its own code.
    let expect = |method: reqwest::Method, path: String, status: StatusCode, code: &'static str| {
        let api = &api;
        async move {
            let (got, body) = api.status(method, &path).await;
            assert_eq!(got, status, "{path}: {body}");
            assert_eq!(body["code"], code, "{path}");
        }
    };
    expect(
        reqwest::Method::DELETE,
        format!("{base}/files?path=inputs&recursive=true"),
        StatusCode::FORBIDDEN,
        "protected_path",
    )
    .await;
    expect(
        reqwest::Method::DELETE,
        format!("{base}/files?path=AUTONOMICS_MANIFEST.json"),
        StatusCode::FORBIDDEN,
        "protected_path",
    )
    .await;
    expect(
        reqwest::Method::POST,
        format!("{base}/files/upload?path=inputs%2Fraw.tsv"),
        StatusCode::FORBIDDEN,
        "protected_path",
    )
    .await;
    expect(
        reqwest::Method::POST,
        format!("{base}/files/upload?path=.git%2Fconfig"),
        StatusCode::FORBIDDEN,
        "protected_path",
    )
    .await;
    expect(
        reqwest::Method::POST,
        format!("{base}/files/upload?path=..%2F..%2Fescape.txt"),
        StatusCode::BAD_REQUEST,
        "invalid_path",
    )
    .await;
    expect(
        reqwest::Method::POST,
        format!("{base}/files/upload?path=%2Fetc%2Fpasswd"),
        StatusCode::BAD_REQUEST,
        "invalid_path",
    )
    .await;
    expect(
        reqwest::Method::POST,
        format!("{base}/files/upload?path="),
        StatusCode::BAD_REQUEST,
        "invalid_path",
    )
    .await;
    assert!(raw.path().join("raw.tsv").is_file());
    assert!(!root.join("work").join("escape.txt").exists());

    // Directory aliases can be expanded and file aliases can be read. Links
    // with unavailable targets are distinguished from ordinary files.
    api.upload(&base, "work/alias-target/deep.txt", b"deep", false)
        .await
        .error_for_status()
        .unwrap();
    std::os::unix::fs::symlink("alias-target", root.join("work/alias")).unwrap();
    std::os::unix::fs::symlink("alias/deep.txt", root.join("work/linked.txt")).unwrap();
    std::os::unix::fs::symlink("missing", root.join("work/broken")).unwrap();
    std::os::unix::fs::symlink(".", root.join("work/back")).unwrap();
    std::os::unix::fs::symlink(raw.path(), root.join("work/escape")).unwrap();
    let work = api.ok(reqwest::Method::GET, &files("work")).await;
    let entry = |name: &str| {
        work.as_array()
            .unwrap()
            .iter()
            .find(|e| e["path"] == name)
            .unwrap()
    };
    assert_eq!(entry("work/alias")["is_dir"], true);
    assert_eq!(entry("work/alias")["is_symlink"], true);
    assert_eq!(entry("work/alias")["readable"], true);
    assert_eq!(entry("work/alias")["children"], 1);
    assert_eq!(entry("work/linked.txt")["len"], 4);
    for path in ["work/broken", "work/escape"] {
        assert_eq!(entry(path)["is_symlink"], true);
        assert_eq!(entry(path)["readable"], false);
        assert_eq!(entry(path)["writable"], false);
    }
    let alias = api.ok(reqwest::Method::GET, &files("work/alias")).await;
    assert_eq!(alias[0]["path"], "work/alias/deep.txt");
    let linked = api
        .request(
            reqwest::Method::GET,
            &format!("{base}/file?path=work/linked.txt"),
        )
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    assert_eq!(linked.text().await.unwrap(), "deep");
    let matches = api
        .ok(
            reqwest::Method::GET,
            &format!("{base}/files?path=work&search=back"),
        )
        .await;
    assert_eq!(matches.as_array().unwrap().len(), 1);
    assert_eq!(matches[0]["is_symlink"], true);

    // A link out of the workspace cannot be browsed or written through.
    expect(
        reqwest::Method::GET,
        files("work/escape"),
        StatusCode::BAD_REQUEST,
        "invalid_path",
    )
    .await;
    expect(
        reqwest::Method::POST,
        format!("{base}/files/upload?path=work%2Fescape%2Fnew.tsv"),
        StatusCode::BAD_REQUEST,
        "invalid_path",
    )
    .await;
    assert!(!raw.path().join("new.tsv").exists());

    // Cleaning empties `work/` only.
    api.upload(&base, "work/cache.bin", b"cache", false)
        .await
        .error_for_status()
        .unwrap();
    api.upload(&base, "outputs/keep.txt", b"keep", false)
        .await
        .error_for_status()
        .unwrap();
    api.request(reqwest::Method::POST, format!("{base}/clean"))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    assert_eq!(std::fs::read_dir(root.join("work")).unwrap().count(), 0);
    assert!(root.join("outputs/keep.txt").is_file());

    // Outputs lists what the deliverables directory holds.
    let outputs = api
        .ok(reqwest::Method::GET, &format!("{base}/outputs"))
        .await;
    assert_eq!(outputs["workspace_id"], id.as_str());
    let entries = outputs["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0]["rel_path"], "outputs/keep.txt");
    assert_eq!(
        entries[0]["host_path"],
        root.join("outputs/keep.txt").display().to_string()
    );
    assert_eq!(
        entries[0]["sha256"],
        "6ca7ea2feefc88ecb5ed6356ed963f47dc9137f82526fdd25d618ea626d0803f"
    );
    assert_eq!(outputs["truncated"], false);

    daemon.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn workspace_file_stream_reports_external_edits_and_atomic_replacements() {
    let daemon = start_test_gateway().await;
    let api = Api {
        http: reqwest::Client::new(),
        base: format!("http://{}", daemon.addr),
        auth: format!("Bearer {}", daemon.token),
    };
    let ws = api
        .request(reqwest::Method::POST, "/acp/workspaces")
        .json(&json!({ "name": "External edits" }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    let root = Path::new(ws["root_path"].as_str().unwrap());
    let path = root.join("work/notes.txt");
    std::fs::write(&path, "initial").unwrap();
    let workspace_id = ws["id"].as_str().unwrap();
    let mut events = api
        .request(reqwest::Method::GET, "/acp/workspace-file-events")
        .query(&[("workspaces", workspace_id)])
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .bytes_stream()
        .eventsource();

    let initial = tokio::time::timeout(std::time::Duration::from_secs(5), events.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(initial.event, workspace_id);
    assert_eq!(initial.data, "null");

    for replacement in [false, true] {
        if replacement {
            let temporary = root.join("work/notes.tmp");
            std::fs::write(&temporary, "replaced").unwrap();
            std::fs::rename(temporary, &path).unwrap();
        } else {
            std::fs::write(&path, "edited elsewhere").unwrap();
        }
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while let Some(event) = events.next().await {
                let event = event.unwrap();
                assert_eq!(event.event, workspace_id);
                let paths: Vec<String> = serde_json::from_str(&event.data).unwrap();
                if paths.iter().any(|path| path == "work/notes.txt") {
                    return;
                }
            }
            panic!("file event stream ended");
        })
        .await
        .expect("workspace should report the edited path");
    }

    drop(events);
    daemon.stop().await;
}

/// What the daemon's event stream says about a workspace change.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn workspace_changes_are_announced_on_the_event_stream() {
    let daemon = start_test_gateway().await;
    let api = Api {
        http: reqwest::Client::new(),
        base: format!("http://{}", daemon.addr),
        auth: format!("Bearer {}", daemon.token),
    };
    let stream = api
        .request(reqwest::Method::GET, "/events")
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .bytes_stream()
        .eventsource();
    let mut events = stream;

    let ws = api
        .request(reqwest::Method::POST, "/acp/workspaces")
        .json(&json!({ "name": "Watched" }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    let id = ws["id"].as_str().unwrap().to_owned();

    let mut seen = Vec::new();
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
    while tokio::time::Instant::now() < deadline {
        let next = tokio::time::timeout_at(deadline, events.next()).await;
        let Ok(Some(Ok(event))) = next else { break };
        if event.event.as_str() == "acp" {
            seen.push(json!({"event": event.event, "kind": event.data}));
        }
        if seen
            .iter()
            .any(|e| e["kind"].to_string().contains("workspace_updated"))
        {
            break;
        }
    }
    assert!(
        seen.iter()
            .any(|e| e["kind"].to_string().contains("workspace_updated")),
        "no workspace_updated event: {seen:?}"
    );
    api.request(reqwest::Method::DELETE, format!("/acp/workspaces/{id}"))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    daemon.stop().await;
}

/// A worktree is derived from a registered repository over REST and removed
/// with `git worktree remove`, leaving the repository itself untouched.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_worktree_is_derived_from_a_registered_repository() {
    let daemon = start_test_gateway().await;
    let api = Api {
        http: reqwest::Client::new(),
        base: format!("http://{}", daemon.addr),
        auth: format!("Bearer {}", daemon.token),
    };
    let repo = tempfile::tempdir().unwrap();
    init_repo(repo.path());

    let parent = api
        .request(reqwest::Method::POST, "/acp/workspaces")
        .json(&json!({
            "name": "Repo",
            "kind": "local",
            "root_path": repo.path().display().to_string()
        }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(parent["kind"], "local");

    let git = api
        .ok(
            reqwest::Method::GET,
            &format!("/acp/workspaces/{}/git", parent["id"].as_str().unwrap()),
        )
        .await;
    assert_eq!(git["branch"], "main");
    assert_eq!(git["is_worktree"], false);

    let (status, _) = api
        .status(
            reqwest::Method::POST,
            &format!(
                "/acp/workspaces/{}/worktrees",
                parent["id"].as_str().unwrap()
            ),
        )
        .await;
    assert_eq!(
        status,
        StatusCode::UNSUPPORTED_MEDIA_TYPE,
        "a body is required"
    );
    let made = api
        .request(
            reqwest::Method::POST,
            format!(
                "/acp/workspaces/{}/worktrees",
                parent["id"].as_str().unwrap()
            ),
        )
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(
        made.status(),
        StatusCode::UNPROCESSABLE_ENTITY,
        "a branch is required"
    );

    let tree = api
        .request(
            reqwest::Method::POST,
            format!(
                "/acp/workspaces/{}/worktrees",
                parent["id"].as_str().unwrap()
            ),
        )
        .json(&json!({ "branch": "feature/one" }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    let root = Path::new(tree["root_path"].as_str().unwrap());
    assert_eq!(
        root.parent().unwrap().file_name().unwrap(),
        parent["id"].as_str().unwrap()
    );
    assert!(root.join("README.md").is_file());
    assert_eq!(tree["git_branch"], "feature/one");

    // Git state and a diff are readable through the same API.
    std::fs::write(root.join("README.md"), "hello\nworld\n").unwrap();
    let diff = api
        .ok(
            reqwest::Method::GET,
            &format!(
                "/acp/workspaces/{}/git/diff?path=README.md",
                tree["id"].as_str().unwrap()
            ),
        )
        .await;
    assert_eq!(diff["files"][0]["path"], "README.md");
    assert_eq!(diff["files"][0]["additions"], 1);
    assert!(diff["diff"].as_str().unwrap().contains("+world"));

    // Uncommitted work stops a removal unless it is forced away.
    let (status, _) = api
        .status(
            reqwest::Method::DELETE,
            &format!("/acp/workspaces/{}", tree["id"].as_str().unwrap()),
        )
        .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert!(root.exists());
    api.request(
        reqwest::Method::DELETE,
        format!(
            "/acp/workspaces/{}?force=true&delete_branch=true",
            tree["id"].as_str().unwrap()
        ),
    )
    .send()
    .await
    .unwrap()
    .error_for_status()
    .unwrap();
    assert!(!root.exists());
    assert!(repo.path().join("README.md").is_file());
    daemon.stop().await;
}

/// The folder browser's listing: subfolders by name, dotfolders only on
/// request, `~` for the home directory, and a typed status for a bad path.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn host_directories_are_listed_for_the_folder_browser() {
    let daemon = start_test_gateway().await;
    let api = Api {
        http: reqwest::Client::new(),
        base: format!("http://{}", daemon.addr),
        auth: format!("Bearer {}", daemon.token),
    };
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir(dir.path().join("zeta")).unwrap();
    std::fs::create_dir(dir.path().join("alpha")).unwrap();
    std::fs::create_dir(dir.path().join(".hidden")).unwrap();
    std::fs::write(dir.path().join("notes.txt"), "a file, not listed").unwrap();
    let shown = dir.path().canonicalize().unwrap().display().to_string();

    let base = "/acp/host-directories";
    let listed = api
        .request(
            reqwest::Method::GET,
            format!("{base}?path={}", dir.path().display()),
        )
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    let names: Vec<&str> = listed["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["name"].as_str().unwrap())
        .collect();
    assert_eq!(
        names,
        ["alpha", "zeta"],
        "folders only, by name, no dotfolders"
    );
    assert_eq!(
        listed["path"], shown,
        "the path comes back with symlinks resolved"
    );
    assert_eq!(
        listed["parent"],
        dir.path().parent().unwrap().display().to_string()
    );
    assert_eq!(listed["truncated"], false);
    let home = std::env::var("HOME").unwrap();
    assert_eq!(
        listed["home"],
        std::path::Path::new(&home)
            .canonicalize()
            .unwrap()
            .display()
            .to_string()
    );

    let with_hidden = api
        .request(
            reqwest::Method::GET,
            format!("{base}?path={}&hidden=true", dir.path().display()),
        )
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(with_hidden["entries"].as_array().unwrap().len(), 3);

    let with_files = api
        .request(
            reqwest::Method::GET,
            format!("{base}?path={}&files=true", dir.path().display()),
        )
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    let entries = with_files["entries"].as_array().unwrap();
    let listed: Vec<(&str, bool)> = entries
        .iter()
        .map(|entry| {
            (
                entry["name"].as_str().unwrap(),
                entry["is_dir"].as_bool().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        listed,
        [("alpha", true), ("notes.txt", false), ("zeta", true)],
        "files are included when asked for and flagged as non-folders"
    );

    let (status, _) = api
        .status(
            reqwest::Method::GET,
            &format!("{base}?path={}", dir.path().join("missing").display()),
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    daemon.stop().await;
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn workspace_session_archive_stops_process_filters_listing_and_auto_unarchives_on_prompt() {
    let daemon = start_test_gateway().await;
    let api = Api {
        http: reqwest::Client::new(),
        base: format!("http://{}", daemon.addr),
        auth: format!("Bearer {}", daemon.token),
    };

    let ws = api
        .request(reqwest::Method::POST, "/acp/workspaces")
        .json(&json!({ "name": "Archive Study" }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    let ws_id = ws["id"].as_str().unwrap().to_owned();

    let script = r#"
        IFS= read -r init_line
        printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentInfo":{"name":"archive-mock","title":"Archive Mock","version":"1.0"},"agentCapabilities":{"sessionCapabilities":{"close":{}}},"authMethods":[]}}'
        IFS= read -r new_line
        printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"ext-arch-1"}}'
        while IFS= read -r line; do
            case "$line" in
                *'"method":"session/prompt"'*)
                    id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
                    printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"ext-arch-1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Restored reply."}}}}'
                    printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\n' "$id"
                    ;;
            esac
        done
    "#;
    let harness = api
        .request(reqwest::Method::POST, "/acp/harnesses")
        .json(&json!({
            "name": "Archive Mock",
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
        .json::<Value>()
        .await
        .unwrap();
    let harness_id = harness["id"].as_str().unwrap().to_owned();

    let session = api
        .request(reqwest::Method::POST, "/acp/sessions")
        .json(&json!({
            "harness_id": harness_id,
            "workspace_id": ws_id,
            "title": "Experiment 1"
        }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    let session_id = session["id"].as_str().unwrap().to_owned();
    assert_eq!(session["archived"], false);

    // Start the harness so archiving proves it shuts down a live process.
    let started = api
        .request(
            reqwest::Method::POST,
            format!("/acp/sessions/{session_id}/start"),
        )
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(started["live"], true);

    // Archive the session.
    let archived = api
        .request(
            reqwest::Method::PATCH,
            format!("/acp/sessions/{session_id}"),
        )
        .json(&json!({ "archived": true }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(archived["archived"], true);
    assert_eq!(archived["live"], false);
    assert_eq!(archived["status"], "stopped");

    // Default session listing hides it; include_archived=true returns it.
    let active_sessions: Vec<Value> = api
        .ok(reqwest::Method::GET, "/acp/sessions")
        .await
        .as_array()
        .unwrap()
        .clone();
    assert!(active_sessions.is_empty());
    let all_sessions: Vec<Value> = api
        .ok(reqwest::Method::GET, "/acp/sessions?include_archived=true")
        .await
        .as_array()
        .unwrap()
        .clone();
    assert_eq!(all_sessions.len(), 1);
    assert_eq!(all_sessions[0]["archived"], true);

    // Workspace active session count excludes archived sessions.
    let workspaces: Vec<Value> = api
        .ok(reqwest::Method::GET, "/acp/workspaces")
        .await
        .as_array()
        .unwrap()
        .clone();
    let ws_view = workspaces
        .iter()
        .find(|item| item["id"].as_str() == Some(ws_id.as_str()))
        .unwrap();
    assert_eq!(ws_view["session_count"], 0);

    // Direct GET still returns the archived session history.
    let detail = api
        .ok(reqwest::Method::GET, &format!("/acp/sessions/{session_id}"))
        .await;
    assert_eq!(detail["archived"], true);

    // Sending a prompt automatically unarchives the session.
    let prompt_resp = api
        .request(
            reqwest::Method::POST,
            format!("/acp/sessions/{session_id}/prompt"),
        )
        .json(&json!({ "text": "Continue analysis" }))
        .send()
        .await
        .unwrap();
    assert_eq!(prompt_resp.status(), StatusCode::ACCEPTED);

    let restored = api
        .ok(reqwest::Method::GET, &format!("/acp/sessions/{session_id}"))
        .await;
    assert_eq!(restored["archived"], false);
    let active_after: Vec<Value> = api
        .ok(reqwest::Method::GET, "/acp/sessions")
        .await
        .as_array()
        .unwrap()
        .clone();
    assert_eq!(active_after.len(), 1);

    let workspaces_after: Vec<Value> = api
        .ok(reqwest::Method::GET, "/acp/workspaces")
        .await
        .as_array()
        .unwrap()
        .clone();
    let ws_view_after = workspaces_after
        .iter()
        .find(|item| item["id"].as_str() == Some(ws_id.as_str()))
        .unwrap();
    assert_eq!(ws_view_after["session_count"], 1);

    // Explicit archive + start auto-unarchive, then explicit archive + PATCH unarchive.
    let re_archived = api
        .request(
            reqwest::Method::PATCH,
            format!("/acp/sessions/{session_id}"),
        )
        .json(&json!({ "archived": true }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(re_archived["archived"], true);
    let woken = api
        .request(
            reqwest::Method::POST,
            format!("/acp/sessions/{session_id}/start"),
        )
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(woken["archived"], false);
    assert_eq!(woken["live"], true);

    let archived_again = api
        .request(
            reqwest::Method::PATCH,
            format!("/acp/sessions/{session_id}"),
        )
        .json(&json!({ "archived": true }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(archived_again["archived"], true);
    let unarchived = api
        .request(
            reqwest::Method::PATCH,
            format!("/acp/sessions/{session_id}"),
        )
        .json(&json!({ "archived": false }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(unarchived["archived"], false);

    daemon.stop().await;
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn idle_and_manual_wiki_distillation_forks_session_and_auto_archives() {
    let daemon = start_test_gateway().await;
    let api = Api {
        http: reqwest::Client::new(),
        base: format!("http://{}", daemon.addr),
        auth: format!("Bearer {}", daemon.token),
    };

    let ws = api
        .request(reqwest::Method::POST, "/acp/workspaces")
        .json(&json!({ "name": "Distill Lab" }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    let ws_id = ws["id"].as_str().unwrap().to_owned();

    // Seed an existing Wiki entry ID so the mock distillation response can cite it.
    let wiki_entry = api
        .request(reqwest::Method::POST, "/wiki/entries")
        .json(&json!({
            "title": "Turso WAL Notes",
            "content": "Initial notes.",
            "tags": ["experience"]
        }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    let wiki_entry_id = wiki_entry["id"].as_str().unwrap().to_owned();

    // Mock ACP harness: advertises selectable models (`model-a` default, `model-b`)
    // and modes (`auto` default, `full-access`), handles set_config_option / set_mode,
    // and returns a structured wiki-distillation-result footer on distillation prompts.
    let script = format!(
        r#"
        IFS= read -r init_line
        printf '%s\n' '{{"jsonrpc":"2.0","id":1,"result":{{"protocolVersion":1,"agentInfo":{{"name":"distill-mock","title":"Distill Mock","version":"1.0"}},"agentCapabilities":{{"sessionCapabilities":{{"close":{{}}}}}},"authMethods":[]}}}}'
        IFS= read -r new_line
        printf '%s\n' '{{"jsonrpc":"2.0","id":2,"result":{{"sessionId":"ext-distill-1","configOptions":[{{"id":"model","name":"Model","category":"model","currentValue":"model-a","options":[{{"value":"model-a","name":"Model A"}},{{"value":"model-b","name":"Model B"}}]}}],"modes":{{"currentModeId":"auto","availableModes":[{{"id":"read-only","name":"Read Only"}},{{"id":"auto","name":"Auto"}},{{"id":"full-access","name":"Full Access"}}]}}}}}}'
        while IFS= read -r line; do
            case "$line" in
                *'"method":"session/set_config_option"'*)
                    id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
                    val=$(printf '%s' "$line" | sed -n 's/.*"value":"\([^"]*\)".*/\1/p')
                    printf '{{"jsonrpc":"2.0","id":%s,"result":{{"configOptions":[{{"id":"model","name":"Model","category":"model","currentValue":"%s","options":[{{"value":"model-a","name":"Model A"}},{{"value":"model-b","name":"Model B"}}]}}]}}}}\n' "$id" "$val"
                    ;;
                *'"method":"session/set_mode"'*)
                    id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
                    printf '{{"jsonrpc":"2.0","id":%s,"result":{{}}}}\n' "$id"
                    ;;
                *'"method":"session/prompt"'*)
                    id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
                    case "$line" in
                        *'wiki-distillation-result'*)
                            printf '%s\n' '{{"jsonrpc":"2.0","method":"session/update","params":{{"sessionId":"ext-distill-1","update":{{"sessionUpdate":"agent_message_chunk","content":{{"type":"text","text":"Distilled key findings.\n```wiki-distillation-result\n{{\"status\":\"completed\",\"summary\":\"Saved Turso WAL fix to Wiki\",\"entries\":[{{\"id\":\"{wiki_entry_id}\",\"title\":\"Turso WAL Notes\",\"action\":\"updated\"}}]}}\n```"}}}}}}}}'
                            ;;
                        *)
                            printf '%s\n' '{{"jsonrpc":"2.0","method":"session/update","params":{{"sessionId":"ext-distill-1","update":{{"sessionUpdate":"agent_message_chunk","content":{{"type":"text","text":"Root cause: WAL busy_timeout was missing."}}}}}}}}'
                            ;;
                    esac
                    printf '{{"jsonrpc":"2.0","id":%s,"result":{{"stopReason":"end_turn"}}}}\n' "$id"
                    ;;
            esac
        done
    "#
    );

    let harness = api
        .request(reqwest::Method::POST, "/acp/harnesses")
        .json(&json!({
            "name": "Distill Mock",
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
        .json::<Value>()
        .await
        .unwrap();
    let harness_id = harness["id"].as_str().unwrap().to_owned();

    let session = api
        .request(reqwest::Method::POST, "/acp/sessions")
        .json(&json!({
            "harness_id": harness_id,
            "workspace_id": ws_id,
            "title": "WAL Debugging"
        }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    let session_id = session["id"].as_str().unwrap().to_owned();

    // Select a non-default model (`model-b`) on the source session before running a turn
    // so we prove the distillation fork mirrors the source session's model and runs in full-access mode.
    api.request(
        reqwest::Method::PUT,
        format!("/acp/sessions/{session_id}/config"),
    )
    .json(&json!({ "config_id": "model", "value": "model-b" }))
    .send()
    .await
    .unwrap()
    .error_for_status()
    .unwrap();

    // Run one real turn on the source session so there is completed history to fork.
    let tracked = daemon
        .acp
        .send_prompt_tracked(&session_id, "Why did Turso return SQLITE_BUSY?".into())
        .await
        .unwrap();
    let outcome = tracked.outcome.await.unwrap();
    assert_eq!(outcome.stop_reason, "end_turn");

    // Configure idle distillation (0s threshold for deterministic immediate sweep).
    daemon.acp.set_distillation_config(acp::DistillationConfig {
        enabled: true,
        idle_threshold_secs: 0,
        min_turns_since_last: 1,
        cooldown_secs: 0,
        max_concurrent: 1,
        default_tags: vec!["experience".into(), "distilled".into()],
        prompt_template: String::new(),
    });

    // Trigger idle sweep -> wakes a fork and distills.
    assert_eq!(daemon.acp.sweep_idle_distillations().await, 1);

    let mut finished_record: Option<Value> = None;
    for _ in 0..100 {
        let list: Vec<Value> = api
            .ok(
                reqwest::Method::GET,
                &format!("/acp/sessions/{session_id}/distillations"),
            )
            .await
            .as_array()
            .unwrap()
            .clone();
        if let Some(first) = list.first()
            && first["status"] != "running"
        {
            finished_record = Some(first.clone());
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    let rec = finished_record.expect("distillation should complete");
    assert_eq!(rec["status"], "completed");
    assert_eq!(rec["trigger_kind"], "idle");
    assert_eq!(rec["summary"], "Saved Turso WAL fix to Wiki");
    assert_eq!(rec["wiki_entries"][0]["id"], wiki_entry_id);
    let fork_id = rec["fork_session_id"]
        .as_str()
        .expect("fork_session_id")
        .to_owned();

    // Wait briefly for post-completion auto-archive of the fork session.
    let mut fork_archived = false;
    for _ in 0..40 {
        let fork = api
            .ok(reqwest::Method::GET, &format!("/acp/sessions/{fork_id}"))
            .await;
        if fork["archived"] == true && fork["live"] == false {
            assert_eq!(fork["research_task"], "experience_distillation");
            assert_eq!(fork["forked_from"]["session_id"], session_id);
            assert_eq!(fork["permission_mode"], "auto_allow_all");
            assert_eq!(fork["modes"]["current_mode_id"], "full-access");
            assert_eq!(fork["config_options"][0]["current_value"], "model-b");
            fork_archived = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert!(
        fork_archived,
        "distillation fork should be stopped and archived"
    );

    // Source session timeline contains a wiki_distillation event.
    let source_detail = api
        .ok(reqwest::Method::GET, &format!("/acp/sessions/{session_id}"))
        .await;
    assert!(
        source_detail["events"]
            .as_array()
            .unwrap()
            .iter()
            .any(|ev| ev["kind"] == "wiki_distillation" && ev["payload"]["status"] == "completed")
    );

    // A second idle sweep does NOT re-distill the same turns or the fork itself.
    assert_eq!(daemon.acp.sweep_idle_distillations().await, 0);

    // Per-session opt-out skips idle distillation even after a new turn.
    api.request(
        reqwest::Method::PATCH,
        format!("/acp/sessions/{session_id}"),
    )
    .json(&json!({ "distillation_opt_out": true }))
    .send()
    .await
    .unwrap()
    .error_for_status()
    .unwrap();
    let tracked2 = daemon
        .acp
        .send_prompt_tracked(&session_id, "Another follow-up question".into())
        .await
        .unwrap();
    let _ = tracked2.outcome.await.unwrap();
    assert_eq!(daemon.acp.sweep_idle_distillations().await, 0);

    // Manual distillation via REST still works even when global auto-distill is disabled.
    daemon.acp.set_distillation_config(acp::DistillationConfig {
        enabled: false,
        ..Default::default()
    });
    let manual_resp = api
        .request(
            reqwest::Method::POST,
            format!("/acp/sessions/{session_id}/distill"),
        )
        .json(&json!({ "force": true }))
        .send()
        .await
        .unwrap();
    assert_eq!(manual_resp.status(), StatusCode::ACCEPTED);
    let manual_body: Value = manual_resp.json().await.unwrap();
    assert_eq!(manual_body["trigger_kind"], "manual");

    daemon.stop().await;
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn distillation_native_fork_fallback_to_session_new_still_delivers_transcript() {
    let daemon = start_test_gateway().await;
    let api = Api {
        http: reqwest::Client::new(),
        base: format!("http://{}", daemon.addr),
        auth: format!("Bearer {}", daemon.token),
    };

    // Mock harness advertises `fork` + `resume`, succeeds on `session/fork`,
    // then rejects `session/resume` so the fork falls back to a fresh `session/new`.
    // On the distillation prompt, it asserts `<forked-transcript>` and the source
    // conversation text were delivered before reporting `completed`.
    let script = r#"
        IFS= read -r init_line
        printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentInfo":{"name":"fallback-mock","title":"Fallback Mock","version":"1.0"},"agentCapabilities":{"sessionCapabilities":{"close":{},"fork":{},"resume":{}}},"authMethods":[]}}'
        sid=""
        while IFS= read -r line; do
            id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
            case "$line" in
                *'"method":"session/new"'*)
                    sid="ext-new-$id"
                    printf '{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"%s"}}\n' "$id" "$sid"
                    ;;
                *'"method":"session/fork"'*)
                    printf '{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"ext-fork-%s"}}\n' "$id" "$id"
                    ;;
                *'"method":"session/resume"'*)
                    printf '{"jsonrpc":"2.0","id":%s,"error":{"code":-32000,"message":"cannot resume forked session"}}\n' "$id"
                    ;;
                *'"method":"session/prompt"'*)
                    case "$line" in
                        *'wiki-distillation-result'*)
                            case "$line" in
                                *'forked-transcript'*'UNIQUE_SOURCE_FINDING_42'*)
                                    printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"%s","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Received full transcript.\\n```wiki-distillation-result\\n{\\"status\\":\\"completed\\",\\"summary\\":\\"Distilled UNIQUE_SOURCE_FINDING_42\\",\\"entries\\":[]}\\n```"}}}}\n' "$sid"
                                    ;;
                                *)
                                    printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"%s","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Missing transcript.\\n```wiki-distillation-result\\n{\\"status\\":\\"skipped\\",\\"summary\\":\\"No prior history received\\",\\"entries\\":[]}\\n```"}}}}\n' "$sid"
                                    ;;
                            esac
                            ;;
                        *)
                            printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"%s","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Confirmed UNIQUE_SOURCE_FINDING_42."}}}}\n' "$sid"
                            ;;
                    esac
                    printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\n' "$id"
                    ;;
            esac
        done
    "#;

    let harness = api
        .request(reqwest::Method::POST, "/acp/harnesses")
        .json(&json!({
            "name": "Fallback Mock",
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
        .json::<Value>()
        .await
        .unwrap();
    let harness_id = harness["id"].as_str().unwrap().to_owned();

    let session = api
        .request(reqwest::Method::POST, "/acp/sessions")
        .json(&json!({
            "harness_id": harness_id,
            "title": "Native Fallback Study"
        }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    let session_id = session["id"].as_str().unwrap().to_owned();

    let tracked = daemon
        .acp
        .send_prompt_tracked(&session_id, "Investigate UNIQUE_SOURCE_FINDING_42".into())
        .await
        .unwrap();
    let outcome = tracked.outcome.await.unwrap();
    assert_eq!(outcome.stop_reason, "end_turn");

    let resp = api
        .request(
            reqwest::Method::POST,
            format!("/acp/sessions/{session_id}/distill"),
        )
        .json(&json!({ "force": true }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::ACCEPTED);

    let mut settled: Option<Value> = None;
    for _ in 0..100 {
        let list: Vec<Value> = api
            .ok(
                reqwest::Method::GET,
                &format!("/acp/sessions/{session_id}/distillations"),
            )
            .await
            .as_array()
            .unwrap()
            .clone();
        if let Some(first) = list.first()
            && first["status"] != "running"
        {
            settled = Some(first.clone());
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    let rec = settled.expect("distillation should settle");
    assert_eq!(rec["status"], "completed");
    assert_eq!(rec["summary"], "Distilled UNIQUE_SOURCE_FINDING_42");

    daemon.stop().await;
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn failed_idle_distillation_consumes_quota_and_does_not_retry() {
    let daemon = start_test_gateway().await;
    let api = Api {
        http: reqwest::Client::new(),
        base: format!("http://{}", daemon.addr),
        auth: format!("Bearer {}", daemon.token),
    };

    // Mock ACP harness: normal turns succeed; distillation prompts fail when the
    // turn history does not yet contain `RECOVER_DISTILL`, and succeed once it does.
    let script = r#"
        IFS= read -r init_line
        printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentInfo":{"name":"fail-distill-mock","title":"Fail Distill Mock","version":"1.0"},"agentCapabilities":{"sessionCapabilities":{"close":{}}},"authMethods":[]}}'
        IFS= read -r new_line
        printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"ext-fail-1"}}'
        while IFS= read -r line; do
            id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
            case "$line" in
                *'"method":"session/prompt"'*)
                    case "$line" in
                        *'wiki-distillation-result'*)
                            case "$line" in
                                *'RECOVER_DISTILL'*)
                                    printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"ext-fail-1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Distilled after recovery.\n```wiki-distillation-result\n{\"status\":\"completed\",\"summary\":\"Recovered distillation\",\"entries\":[]}\n```"}}}}'
                                    printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\n' "$id"
                                    ;;
                                *)
                                    printf '{"jsonrpc":"2.0","id":%s,"error":{"code":-32000,"message":"simulated distillation failure"}}\n' "$id"
                                    ;;
                            esac
                            ;;
                        *)
                            printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"ext-fail-1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Turn answer recorded."}}}}'
                            printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\n' "$id"
                            ;;
                    esac
                    ;;
            esac
        done
    "#;

    let harness = api
        .request(reqwest::Method::POST, "/acp/harnesses")
        .json(&json!({
            "name": "Fail Distill Mock",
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
        .json::<Value>()
        .await
        .unwrap();
    let harness_id = harness["id"].as_str().unwrap().to_owned();

    let session = api
        .request(reqwest::Method::POST, "/acp/sessions")
        .json(&json!({
            "harness_id": harness_id,
            "title": "Failure Quota Study"
        }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    let session_id = session["id"].as_str().unwrap().to_owned();

    // Complete 1 turn on the source session.
    let tracked = daemon
        .acp
        .send_prompt_tracked(&session_id, "First turn before failed distillation".into())
        .await
        .unwrap();
    assert_eq!(tracked.outcome.await.unwrap().stop_reason, "end_turn");

    // Configure idle distillation with 0s threshold and 0s cooldown.
    daemon.acp.set_distillation_config(acp::DistillationConfig {
        enabled: true,
        idle_threshold_secs: 0,
        min_turns_since_last: 1,
        cooldown_secs: 0,
        max_concurrent: 1,
        default_tags: vec!["experience".into(), "distilled".into()],
        prompt_template: String::new(),
    });

    // First sweep starts distillation, which fails.
    assert_eq!(daemon.acp.sweep_idle_distillations().await, 1);

    let mut failed_record: Option<Value> = None;
    for _ in 0..100 {
        let list: Vec<Value> = api
            .ok(
                reqwest::Method::GET,
                &format!("/acp/sessions/{session_id}/distillations"),
            )
            .await
            .as_array()
            .unwrap()
            .clone();
        if let Some(first) = list.first()
            && first["status"] != "running"
        {
            failed_record = Some(first.clone());
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    let rec = failed_record.expect("failed distillation record should settle");
    assert_eq!(rec["status"], "failed");
    assert_eq!(rec["trigger_kind"], "idle");

    // Wait for the in-flight guard to drop after archiving the failed fork.
    let fork_id = rec["fork_session_id"]
        .as_str()
        .expect("fork_session_id")
        .to_owned();
    for _ in 0..40 {
        let fork = api
            .ok(reqwest::Method::GET, &format!("/acp/sessions/{fork_id}"))
            .await;
        if fork["archived"] == true && fork["live"] == false {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }

    // Repeated idle sweeps MUST NOT retry the failed distillation, even with 0s cooldown.
    assert_eq!(daemon.acp.sweep_idle_distillations().await, 0);
    assert_eq!(daemon.acp.sweep_idle_distillations().await, 0);

    // Direct idle trigger without `force` is also rejected as already settled.
    let err = daemon
        .acp
        .trigger_distillation(&session_id, acp::DistillationTriggerKind::Idle, false)
        .await
        .expect_err("idle trigger should not retry already-failed turns");
    assert!(matches!(err, acp::AcpError::InvalidConfig(_)));

    // Require 2 new turns since the last distillation: 1 new turn is not enough,
    // proving the failed run consumed the prior distillation quota like a success.
    daemon.acp.set_distillation_config(acp::DistillationConfig {
        enabled: true,
        idle_threshold_secs: 0,
        min_turns_since_last: 2,
        cooldown_secs: 0,
        max_concurrent: 1,
        default_tags: vec!["experience".into(), "distilled".into()],
        prompt_template: String::new(),
    });
    let tracked2 = daemon
        .acp
        .send_prompt_tracked(&session_id, "Second turn after failure".into())
        .await
        .unwrap();
    assert_eq!(tracked2.outcome.await.unwrap().stop_reason, "end_turn");
    assert_eq!(daemon.acp.sweep_idle_distillations().await, 0);

    // A second new turn reaches `min_turns_since_last = 2` and triggers a fresh distillation.
    let tracked3 = daemon
        .acp
        .send_prompt_tracked(&session_id, "Third turn with RECOVER_DISTILL".into())
        .await
        .unwrap();
    assert_eq!(tracked3.outcome.await.unwrap().stop_reason, "end_turn");
    assert_eq!(daemon.acp.sweep_idle_distillations().await, 1);

    let mut second_record: Option<Value> = None;
    for _ in 0..100 {
        let list: Vec<Value> = api
            .ok(
                reqwest::Method::GET,
                &format!("/acp/sessions/{session_id}/distillations"),
            )
            .await
            .as_array()
            .unwrap()
            .clone();
        if list.len() >= 2 && list[0]["status"] != "running" {
            second_record = Some(list[0].clone());
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    let rec2 = second_record.expect("second distillation should complete");
    assert_eq!(rec2["status"], "completed");
    assert_eq!(rec2["summary"], "Recovered distillation");

    // And once settled again, no further automatic distillation runs.
    assert_eq!(daemon.acp.sweep_idle_distillations().await, 0);

    daemon.stop().await;
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn forked_session_does_not_immediately_trigger_idle_distillation() {
    let daemon = start_test_gateway().await;
    let api = Api {
        http: reqwest::Client::new(),
        base: format!("http://{}", daemon.addr),
        auth: format!("Bearer {}", daemon.token),
    };

    let script = r#"
        IFS= read -r init_line
        printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentInfo":{"name":"fork-distill-mock","title":"Fork Distill Mock","version":"1.0"},"agentCapabilities":{"sessionCapabilities":{"close":{}}},"authMethods":[]}}'
        IFS= read -r new_line
        printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"ext-fork-distill-1"}}'
        while IFS= read -r line; do
            id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
            case "$line" in
                *'"method":"session/prompt"'*)
                    case "$line" in
                        *'wiki-distillation-result'*)
                            printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"ext-fork-distill-1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Distilled.\n```wiki-distillation-result\n{\"status\":\"completed\",\"summary\":\"Captured fork findings\",\"entries\":[]}\n```"}}}}'
                            ;;
                        *)
                            printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"ext-fork-distill-1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Recorded answer."}}}}'
                            ;;
                    esac
                    printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\n' "$id"
                    ;;
            esac
        done
    "#;

    let harness = api
        .request(reqwest::Method::POST, "/acp/harnesses")
        .json(&json!({
            "name": "Fork Distill Mock",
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
        .json::<Value>()
        .await
        .unwrap();
    let harness_id = harness["id"].as_str().unwrap().to_owned();

    let source = api
        .request(reqwest::Method::POST, "/acp/sessions")
        .json(&json!({
            "harness_id": harness_id,
            "title": "Source Session"
        }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    let source_id = source["id"].as_str().unwrap().to_owned();

    // Complete one turn on the source session and settle its idle distillation first.
    let tracked = daemon
        .acp
        .send_prompt_tracked(&source_id, "Original investigation".into())
        .await
        .unwrap();
    assert_eq!(tracked.outcome.await.unwrap().stop_reason, "end_turn");

    daemon.acp.set_distillation_config(acp::DistillationConfig {
        enabled: true,
        idle_threshold_secs: 0,
        min_turns_since_last: 1,
        cooldown_secs: 0,
        max_concurrent: 2,
        default_tags: vec!["experience".into(), "distilled".into()],
        prompt_template: String::new(),
    });
    assert_eq!(daemon.acp.sweep_idle_distillations().await, 1);

    for _ in 0..100 {
        let list: Vec<Value> = api
            .ok(
                reqwest::Method::GET,
                &format!("/acp/sessions/{source_id}/distillations"),
            )
            .await
            .as_array()
            .unwrap()
            .clone();
        if let Some(first) = list.first()
            && first["status"] != "running"
        {
            assert_eq!(first["status"], "completed");
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }

    // Fork the source session. Even with idle_threshold_secs = 0, the newly forked
    // session has no turns of its own and MUST NOT immediately trigger auto-distillation.
    let forked = api
        .request(
            reqwest::Method::POST,
            format!("/acp/sessions/{source_id}/fork"),
        )
        .json(&json!({}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    let fork_id = forked["id"].as_str().unwrap().to_owned();

    assert_eq!(daemon.acp.sweep_idle_distillations().await, 0);
    let err = daemon
        .acp
        .trigger_distillation(&fork_id, acp::DistillationTriggerKind::Idle, false)
        .await
        .expect_err("idle trigger must reject a fork with no new turns");
    assert!(matches!(err, acp::AcpError::InvalidConfig(_)));
    let fork_distillations: Vec<Value> = api
        .ok(
            reqwest::Method::GET,
            &format!("/acp/sessions/{fork_id}/distillations"),
        )
        .await
        .as_array()
        .unwrap()
        .clone();
    assert!(fork_distillations.is_empty());

    // Once the forked session completes a new turn of its own, idle distillation runs.
    let fork_turn = daemon
        .acp
        .send_prompt_tracked(&fork_id, "Explore alternative approach".into())
        .await
        .unwrap();
    assert_eq!(fork_turn.outcome.await.unwrap().stop_reason, "end_turn");

    assert_eq!(daemon.acp.sweep_idle_distillations().await, 1);

    let mut settled_fork_distill: Option<Value> = None;
    for _ in 0..100 {
        let list: Vec<Value> = api
            .ok(
                reqwest::Method::GET,
                &format!("/acp/sessions/{fork_id}/distillations"),
            )
            .await
            .as_array()
            .unwrap()
            .clone();
        if let Some(first) = list.first()
            && first["status"] != "running"
        {
            settled_fork_distill = Some(first.clone());
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    let rec = settled_fork_distill.expect("fork distillation should complete after new turn");
    assert_eq!(rec["status"], "completed");
    assert_eq!(rec["trigger_kind"], "idle");
    assert_eq!(daemon.acp.sweep_idle_distillations().await, 0);

    daemon.stop().await;
}

#[tokio::test]
async fn host_folder_creation_only_adds_one_new_directory() {
    let daemon = start_test_gateway().await;
    let dir = tempfile::tempdir().unwrap();
    let url = format!("http://{}/api/v1/acp/host-directories", daemon.addr);
    let client = reqwest::Client::new();
    let body = |name: &str| json!({"parent": dir.path(), "name": name});
    let response = client.post(&url).json(&body("study")).send().await.unwrap();
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    assert!(!dir.path().join("study").exists());
    for (input, expected) in [
        (body("study"), StatusCode::NO_CONTENT),
        (body("study"), StatusCode::CONFLICT),
        (body(".."), StatusCode::BAD_REQUEST),
        (body("study/sub"), StatusCode::BAD_REQUEST),
        (body("../outside"), StatusCode::BAD_REQUEST),
        (
            json!({"parent": "relative", "name":"study"}),
            StatusCode::BAD_REQUEST,
        ),
        (
            json!({"parent":dir.path().join("missing"),"name":"study"}),
            StatusCode::NOT_FOUND,
        ),
    ] {
        let response = client
            .post(&url)
            .bearer_auth(&daemon.token)
            .json(&input)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), expected, "{input}");
    }
    assert!(dir.path().join("study").is_dir());
    assert_eq!(dir.path().join("study").read_dir().unwrap().count(), 0);
    daemon.stop().await;
}
