//! Exercise the public library API with a temporary gateway home and actual placements.
#![cfg(unix)]

use gateway::testing::start_test_gateway;
use reqwest::{Client, RequestBuilder, StatusCode};
use serde_json::{Value, json};
use std::fs;
use std::path::Path;

struct Api {
    base: String,
    token: String,
    client: Client,
}

impl Api {
    fn new(addr: std::net::SocketAddr, token: &str) -> Self {
        Self {
            base: format!("http://{addr}/api/v1/acp/skills"),
            client: Client::new(),
            token: token.to_owned(),
        }
    }

    fn post(&self, endpoint: &str, body: Value) -> RequestBuilder {
        self.client
            .post(format!("{}/{endpoint}", self.base))
            .bearer_auth(&self.token)
            .json(&body)
    }

    async fn request(&self, endpoint: &str, body: Value) -> Value {
        let response = self.post(endpoint, body).send().await.unwrap();
        let status = response.status();
        let value = response.text().await.unwrap();
        assert_eq!(status, StatusCode::OK, "{value}");
        serde_json::from_str(&value).unwrap()
    }

    async fn inventory(&self) -> Vec<Value> {
        self.client
            .get(format!("{}/inventory", self.base))
            .bearer_auth(&self.token)
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap()
    }

    async fn preview(&self, change: Value) -> Value {
        self.request("preview", json!({"items":[change]})).await
    }

    async fn apply(&self, name: &str, preview: &Value) -> Value {
        self.request(
            "apply",
            json!({"plan_id":preview["plan_id"],"names":[name]}),
        )
        .await
    }

    async fn change(&self, record: &Value, mut change: Value) -> Value {
        change["revision"] = record["operation_id"].clone();
        change["name"] = record["name"].clone();
        let preview = self.preview(change).await;
        assert_eq!(preview["items"][0]["conflicts"], json!([]), "{preview}");
        let result = self.apply(record["name"].as_str().unwrap(), &preview).await;
        assert_eq!(result["items"][0]["status"], "applied", "{result}");
        self.inventory()
            .await
            .into_iter()
            .find(|row| row["name"] == record["name"])
            .unwrap_or(Value::Null)
    }
}

fn package(dir: &Path, name: &str, version: &str) {
    fs::create_dir_all(dir.join("references")).unwrap();
    fs::write(dir.join("SKILL.md"),format!("---\nname: {name}\ndescription: A sample\nmetadata:\n  version: \"{version}\"\n---\n{version}\n")).unwrap();
    fs::write(dir.join("references/guide.md"), version).unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn browse_skill_files_within_the_selected_installation() {
    let gateway = start_test_gateway().await;
    let api = Api::new(gateway.addr, &gateway.token);
    let discovered_root = gateway.acp.home_dir().join(".agents/skills/local-sample");
    package(&discovered_root, "local-sample", "1");
    let scan: Value = api
        .client
        .get(&api.base)
        .bearer_auth(&api.token)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let skill = scan["skills"]
        .as_array()
        .unwrap()
        .iter()
        .find(|skill| skill["name"] == "local-sample")
        .unwrap();
    let read_discovered = |id: &str| {
        api.client
            .get(format!("{}/discovered/manifest", api.base))
            .bearer_auth(&api.token)
            .query(&[("id", id)])
            .send()
    };
    let manifest: Value = read_discovered(skill["id"].as_str().unwrap())
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        manifest["content"],
        fs::read_to_string(discovered_root.join("SKILL.md")).unwrap()
    );
    assert_eq!(
        read_discovered("unknown").await.unwrap().status(),
        StatusCode::NOT_FOUND
    );

    let source = tempfile::tempdir().unwrap();
    package(source.path(), "sample", "1");
    fs::write(source.path().join("icon.bin"), b"x\0y").unwrap();
    let candidates = api
        .request(
            "resolve",
            json!({"source":{"local_dir":{"path":source.path()}}}),
        )
        .await;
    api.install_candidate(&candidates[0]).await;
    let row = api.inventory().await.remove(0);
    let root = Path::new(row["canonical_path"].as_str().unwrap());
    let revision = row["operation_id"].as_str().unwrap();
    let read = |name: &str, revision: Option<&str>, file: &str| {
        api.client
            .get(format!("{}/inventory/file", api.base))
            .bearer_auth(&api.token)
            .query(&[("name", name), ("file", file)])
            .query(&[("revision", revision)])
            .send()
    };
    let installed = |file: &str| read("sample", Some(revision), file);
    fs::write(root.join("references/guide.md"), "本地修改").unwrap();
    for (path, expected) in [
        ("references/guide.md", json!("本地修改")),
        ("icon.bin", Value::Null),
    ] {
        let response = installed(path).await.unwrap().error_for_status().unwrap();
        assert_eq!(
            response.json::<Value>().await.unwrap(),
            json!({"content": expected})
        );
    }
    assert_eq!(
        read("sample", Some("stale"), "SKILL.md")
            .await
            .unwrap()
            .status(),
        StatusCode::CONFLICT
    );
    assert_eq!(
        read("sample", None, "SKILL.md").await.unwrap().status(),
        StatusCode::NOT_FOUND
    );
    let bundled = read("autonomics-evidence", None, "SKILL.md").await.unwrap();
    assert!(
        bundled.json::<Value>().await.unwrap()["content"]
            .as_str()
            .unwrap()
            .contains("autonomics-evidence")
    );
    let bib_endpoints = read("autonomics-bibliography", None, "references/endpoints.md")
        .await
        .unwrap();
    assert!(
        bib_endpoints.json::<Value>().await.unwrap()["content"]
            .as_str()
            .unwrap()
            .contains("/api/v1/bib/citekeys/resolve")
    );
    let bib_openapi = read("autonomics-bibliography", None, "references/openapi.json")
        .await
        .unwrap();
    assert!(
        bib_openapi.json::<Value>().await.unwrap()["content"]
            .as_str()
            .unwrap()
            .contains("\"openapi\"")
    );
    let orch_skill = read("autonomics-orchestration", None, "SKILL.md")
        .await
        .unwrap();
    assert!(
        orch_skill.json::<Value>().await.unwrap()["content"]
            .as_str()
            .unwrap()
            .contains("autonomics-orchestration")
    );
    let orch_contract = read(
        "autonomics-orchestration",
        None,
        "references/api-contract.md",
    )
    .await
    .unwrap();
    assert!(
        orch_contract.json::<Value>().await.unwrap()["content"]
            .as_str()
            .unwrap()
            .contains("/api/v1/acp/sessions")
    );
    let orch_patterns = read("autonomics-orchestration", None, "references/patterns.md")
        .await
        .unwrap();
    assert!(
        orch_patterns.json::<Value>().await.unwrap()["content"]
            .as_str()
            .unwrap()
            .contains("wait_turn")
    );
    let browser_skill = read("autonomics-browser", None, "SKILL.md").await.unwrap();
    assert!(
        browser_skill.json::<Value>().await.unwrap()["content"]
            .as_str()
            .unwrap()
            .contains("autonomics-browser")
    );
    let browser_commands = read("autonomics-browser", None, "references/commands.md")
        .await
        .unwrap();
    assert!(
        browser_commands.json::<Value>().await.unwrap()["content"]
            .as_str()
            .unwrap()
            .contains("autonomics browser")
    );
    let browser_troubleshooting = read("autonomics-browser", None, "references/troubleshooting.md")
        .await
        .unwrap();
    assert!(
        browser_troubleshooting.json::<Value>().await.unwrap()["content"]
            .as_str()
            .unwrap()
            .contains("browser_not_shared")
    );
    std::os::unix::fs::symlink(source.path(), root.join("outside")).unwrap();
    std::os::unix::fs::symlink(source.path().join("SKILL.md"), root.join("link")).unwrap();
    for file in [
        "../SKILL.md",
        "/SKILL.md",
        "references",
        "missing.md",
        "link",
        "outside/SKILL.md",
    ] {
        assert!(
            installed(file).await.unwrap().status().is_client_error(),
            "{file}"
        );
    }
    gateway.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn install_update_repair_rollback_and_remove() {
    let gateway = start_test_gateway().await;
    let api = Api::new(gateway.addr, &gateway.token);
    let home = gateway.acp.home_dir();
    let shared = home.join(".agents/skills/sample");
    let claude = home.join(".claude/skills/sample");
    let source = tempfile::tempdir().unwrap();
    package(source.path(), "sample", "1");
    let candidates = api
        .request(
            "resolve",
            json!({"source":{"local_dir":{"path":source.path()}}}),
        )
        .await;
    let plan = api
        .preview(
            json!({"name":"sample","action":"install","candidate":candidates[0],
        "providers":["codex","gemini","claude-code"]}),
        )
        .await;
    assert_eq!(plan["items"][0]["conflicts"], json!([]), "{plan}");
    assert_eq!(plan["items"][0]["paths"].as_array().unwrap().len(), 3);
    assert!(!shared.exists());
    let result = api.apply("sample", &plan).await;
    assert_eq!(result["items"][0]["status"], "applied", "{result}");
    assert_eq!(
        api.apply("sample", &plan).await["items"][0]["status"],
        "unchanged"
    );
    assert!(shared.is_symlink() && claude.is_symlink());
    assert_eq!(
        shared.canonicalize().unwrap(),
        claude.canonicalize().unwrap()
    );
    let row = api.inventory().await.remove(0);
    assert_eq!(row["version"], "1");
    let stale = api
        .preview(json!({"action":"uninstall","name":"sample","revision":row["operation_id"]}))
        .await;
    let row = api
        .change(&row, json!({"action":"targets","providers":["gemini"]}))
        .await;
    assert!(shared.exists() && !claude.is_symlink());
    let response = api
        .post(
            "apply",
            json!({"names":["sample"],"plan_id":stale["plan_id"]}),
        )
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::CONFLICT);
    package(source.path(), "sample", "2");
    let check = json!({"names":["sample"]});
    let row = api
        .change(
            &row,
            json!({"action":"preferences","pinned":true,"recommended":false}),
        )
        .await;
    assert_eq!(row["recommended"], false);
    assert!(api.request("resolve", check.clone()).await[0]["candidate"].is_null());
    let row = api
        .change(&row, json!({"action":"preferences","pinned":false}))
        .await;
    let candidate = api.request("resolve", check).await[0]["candidate"].clone();
    assert_eq!(candidate["version"], "2");
    let plan = api.preview(json!({"action":"update","name":"sample","candidate":candidate,"revision":row["operation_id"]})).await;
    assert!(
        plan["items"][0]["diff"]
            .to_string()
            .contains("references/guide.md"),
        "{plan}"
    );
    // Only the previewed payload may be committed, even after the source disappears.
    drop(source);
    api.apply("sample", &plan).await;
    let row = api.inventory().await.remove(0);
    assert_eq!(row["version"], "2");
    assert_eq!(row["previous"], "1");
    let guide = shared.join("references/guide.md");
    assert_eq!(fs::read_to_string(&guide).unwrap(), "2");
    fs::write(&guide, "custom").unwrap();
    let details: Vec<Value> = api
        .client
        .get(format!("{}/inventory?name=sample", api.base))
        .bearer_auth(&api.token)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let details = &details[0];
    assert!(
        details["manifest"]
            .as_str()
            .unwrap()
            .contains("name: sample")
    );
    assert!(
        details["files"]
            .as_array()
            .unwrap()
            .contains(&json!("references/guide.md"))
    );
    assert!(details["local_diff"].to_string().contains("+custom"));
    assert!(row.get("manifest").is_none());
    let repair = json!({"name":"sample","action":"repair","revision":row["operation_id"]});
    let refused = api.preview(repair.clone()).await;
    assert!(
        !refused["items"][0]["conflicts"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    let mut repair = repair;
    repair["backup"] = json!(true);
    let repair = api.preview(repair).await;
    let backup = repair["items"][0]["paths"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["action"] == "backup")
        .unwrap();
    api.apply("sample", &repair).await;
    assert_eq!(
        fs::read_to_string(Path::new(backup["path"].as_str().unwrap()).join("references/guide.md"))
            .unwrap(),
        "custom"
    );
    assert_eq!(fs::read_to_string(&guide).unwrap(), "2");
    let row = api.inventory().await.remove(0);
    fs::remove_file(&shared).unwrap();
    let row = api.change(&row, json!({"action":"repair"})).await;
    assert!(shared.is_symlink());
    let row = api.change(&row, json!({"action":"rollback"})).await;
    assert_eq!(row["version"], "1");
    assert_eq!(fs::read_to_string(&guide).unwrap(), "1");
    let row = api
        .change(&row, json!({"action":"targets","providers":[]}))
        .await;
    assert!(!shared.is_symlink());
    let canonical = row["canonical_path"].as_str().unwrap().to_owned();
    assert!(Path::new(&canonical).is_dir());
    let row = api
        .change(
            &row,
            json!({"action":"targets","providers":["claude-code"],"copies":true}),
        )
        .await;
    assert!(claude.is_dir() && !claude.is_symlink());
    assert!(
        api.change(&row, json!({"action":"uninstall"}))
            .await
            .is_null()
    );
    assert!(!claude.exists() && !Path::new(&canonical).exists());
    gateway.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "reads the two public scientific skill repositories"]
async fn install_selected_science_skills_from_github() {
    let gateway = start_test_gateway().await;
    let api = Api::new(gateway.addr, &gateway.token);
    let mut changes = Vec::new();
    let mut names = Vec::new();
    for (repo, commit, count, name) in [
        (
            "google-deepmind/science-skills/",
            "370f8f33e5bb27dffe8289ea9bdec436686613ce",
            40,
            "literature-search-openalex",
        ),
        (
            "K-Dense-AI/scientific-agent-skills",
            "157fc7be3a4b6784821be0b58fa19d69b26990e0",
            177,
            "scanpy",
        ),
    ] {
        let choices = api
            .request(
                "resolve",
                json!({"source":{"git_hub":{"repo":repo,"reference":commit}}}),
            )
            .await;
        let items = choices.as_array().unwrap();
        assert_eq!(items.len(), count);
        let item = items.iter().find(|row| row["name"] == name).unwrap();
        changes.push(json!({"action":"install","candidate":item,"name":name,"providers":["codex","claude-code"]}));
        names.push(name);
    }
    let plan = api.request("preview", json!({"items":changes})).await;
    for item in plan["items"].as_array().unwrap() {
        assert_eq!(item["conflicts"], json!([]), "{item}");
    }
    let result = api
        .request("apply", json!({"names":names,"plan_id":plan["plan_id"]}))
        .await;
    assert!(
        result["items"]
            .as_array()
            .unwrap()
            .iter()
            .all(|i| i["status"] == "applied"),
        "{result}"
    );
    let rows = api.inventory().await;
    assert_eq!(rows.len(), 2);
    let lock = api.request("locks/export", json!({"names":names})).await;
    for skill in lock["skills"].as_array().unwrap() {
        assert_eq!(skill["github"]["commit"].as_str().unwrap().len(), 40);
        assert_eq!(skill["github"]["tree"].as_str().unwrap().len(), 40);
        assert!(skill["github"]["path"].is_string());
    }
    for row in rows {
        let name = row["name"].as_str().unwrap();
        let path = gateway.acp.home_dir().join(".agents/skills").join(name);
        assert!(path.join("SKILL.md").is_file() && path.join("scripts").is_dir());
        assert_eq!(row["pinned"], true);
        assert_eq!(row["issues"], json!([]));
        assert!(
            api.change(&row, json!({"action":"uninstall"}))
                .await
                .is_null()
        );
        assert!(!path.is_symlink());
    }
    gateway.stop().await;

    // No local snapshots or source paths are available on the second machine.
    let receiver = start_test_gateway().await;
    let other = Api::new(receiver.addr, &receiver.token);
    let workspace = other.workspace().await;
    let restore = json!({"workspace_id":workspace["id"],"lock":lock,"providers":["codex"]});
    let plan = other.request("locks/preview", restore.clone()).await;
    for item in plan["items"].as_array().unwrap() {
        assert_eq!(item["conflicts"], json!([]), "{item}");
    }
    let outcome = other
        .request("apply", json!({"names":names,"plan_id":plan["plan_id"]}))
        .await;
    assert!(
        outcome["items"]
            .as_array()
            .unwrap()
            .iter()
            .all(|r| r["status"] == "applied"),
        "{outcome}"
    );
    let checks = other.request("locks/check", restore).await;
    assert!(
        checks
            .as_array()
            .unwrap()
            .iter()
            .all(|r| r["status"] == "ready"),
        "{checks}"
    );
    assert!(other.inventory().await.is_empty());
    receiver.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn harness_targets_conflicts_and_retry() {
    let gateway = start_test_gateway().await;
    let api = Api::new(gateway.addr, &gateway.token);
    let home = gateway.acp.home_dir();
    let isolated = home.join("separate");
    let mut ids = vec![];
    for (name, env) in [
        ("A", json!({})),
        ("B", json!({})),
        ("C", json!({"CLAUDE_CONFIG_DIR":isolated})),
    ] {
        let reply: Value = api
            .client
            .post(format!("http://{}/api/v1/acp/harnesses", gateway.addr))
            .bearer_auth(&api.token)
            .json(&json!({"name":name, "preset":"claude-code","command":"unused", "env":env}))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        ids.push(reply["id"].clone());
    }
    let source = tempfile::tempdir().unwrap();
    let mut changes = vec![];
    for name in ["demo", "conflict"] {
        let path = source.path().join(name);
        package(&path, name, "1");
        let choices = api
            .request("resolve", json!({"source":{"local_dir":{"path":path}}}))
            .await;
        changes.push(json!({"action":"install","name":name,"candidate":choices[0],"providers":[],"harness_ids":ids}));
    }
    let duplicates = api
        .request("preview", json!({"items":[changes[0],changes[0]]}))
        .await;
    assert!(
        duplicates["items"]
            .as_array()
            .unwrap()
            .iter()
            .all(|i| i["conflicts"] != json!([]))
    );
    let plan = api.request("preview", json!({"items":changes})).await;
    let paths = plan["items"][0]["paths"].as_array().unwrap();
    assert_eq!(paths.len(), 3, "{plan}");
    assert!(
        paths
            .iter()
            .any(|p| p["harness_ids"].as_array().unwrap().len() == 2)
    );
    let occupied = isolated.join("skills/conflict");
    package(&occupied, "conflict", "other");
    let apply = json!({"plan_id":plan["plan_id"],"names":["demo","conflict"]});
    let result = api.request("apply", apply.clone()).await;
    assert_eq!(result["items"][0]["status"], "applied", "{result}");
    assert_eq!(result["items"][1]["status"], "failed");
    assert_eq!(
        fs::read_to_string(occupied.join("references/guide.md")).unwrap(),
        "other"
    );
    assert!(!home.join(".claude/skills/conflict").is_symlink());
    fs::remove_dir_all(&occupied).unwrap();
    let retry = api.request("apply", apply).await;
    assert_eq!(retry["items"][0]["status"], "unchanged");
    assert_eq!(retry["items"][1]["status"], "applied");
    let row = api
        .inventory()
        .await
        .into_iter()
        .find(|row| row["name"] == "demo")
        .unwrap();
    assert_eq!(row["provider_targets"], json!([]));
    assert_eq!(row["harness_ids"].as_array().unwrap().len(), 3);
    let shared = home.join(".claude/skills/demo");
    let private = isolated.join("skills/demo");
    assert!(private.is_symlink() && shared.is_symlink());
    let row = api
        .change(
            &row,
            json!({"action":"targets","providers":[],"harness_ids":[ids[1]]}),
        )
        .await;
    assert!(shared.is_symlink() && !private.is_symlink());
    fs::remove_file(&shared).unwrap();
    std::os::unix::fs::symlink(source.path(), &shared).unwrap();
    let result = api
        .preview(json!({"name":"demo","action":"repair","revision":row["operation_id"]}))
        .await;
    assert_ne!(result["items"][0]["conflicts"], json!([]));
    api.change(&row, json!({"action":"targets","providers":[]}))
        .await;
    assert_eq!(fs::read_link(shared).unwrap(), source.path());
    gateway.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn migrate_legacy_layout_and_recover_corrupt_snapshot() {
    let gateway = start_test_gateway().await;
    let api = Api::new(gateway.addr, &gateway.token);
    let source = tempfile::tempdir().unwrap();
    package(source.path(), "legacy", "1");
    let shared = gateway.acp.home_dir().join(".agents/skills/legacy");
    let ledger = gateway.acp.state_dir().join("skills");
    let installation = json!({"source":{"local_dir":{"path":source.path()}},"providers":[]});
    let response = api
        .post("install", installation.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(
        response.status(),
        StatusCode::CREATED,
        "{}",
        response.text().await.unwrap()
    );
    assert!(shared.is_dir() && !shared.is_symlink());
    let path = ledger.join("installs.json");
    let mut previous: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    previous["version"] = json!(1);
    fs::write(&path, previous.to_string()).unwrap();
    let row = api.inventory().await.remove(0);
    assert_eq!(row["managed_layout"], false);
    let row = api
        .change(&row, json!({"action":"targets","providers":[]}))
        .await;
    assert!(!shared.exists());
    assert_eq!(
        fs::read_to_string(ledger.join("installs.v1.json")).unwrap(),
        previous.to_string()
    );
    assert_eq!(row["managed_layout"], true);
    assert_eq!(
        api.post("install", installation)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::CONFLICT
    );
    assert_eq!(
        api.post("uninstall", json!({"name":"legacy"}))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::CONFLICT
    );
    let store = ledger.join("versions");
    let snapshot = fs::read_dir(&store)
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    fs::write(snapshot.join("SKILL.md"), "corrupt").unwrap();
    package(source.path(), "legacy", "2");
    let candidate =
        api.request("resolve", json!({"names":["legacy"]})).await[0]["candidate"].clone();
    let plan=api.preview(json!({"action":"update","name":"legacy","candidate":candidate,"revision":row["operation_id"]})).await;
    assert_ne!(plan["items"][0]["conflicts"], json!([]));
    let row = api.inventory().await.remove(0);
    assert_ne!(row["issues"], json!([]));
    let row = api.change(&row, json!({"action":"repair"})).await;
    assert_eq!(row["issues"], json!([]));
    assert_eq!(row["version"], "1");
    let row = api
        .change(&row, json!({"action":"update","candidate":candidate}))
        .await;
    assert_eq!(row["previous"], "1");
    let row = api.change(&row, json!({"action":"rollback"})).await;
    assert_eq!(row["version"], "1");
    gateway.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn repair_never_upgrades_an_unavailable_baseline() {
    let gateway = start_test_gateway().await;
    let api = Api::new(gateway.addr, &gateway.token);
    let source = tempfile::tempdir().unwrap();
    package(source.path(), "offline", "1");
    let candidate = api
        .request(
            "resolve",
            json!({"source":{"local_dir":{"path":source.path()}}}),
        )
        .await;
    let plan = api
        .preview(
            json!({"action":"install","candidate":candidate[0],"name":"offline","providers":[]}),
        )
        .await;
    api.apply("offline", &plan).await;
    let row = api.inventory().await.remove(0);
    let root = Path::new(row["canonical_path"].as_str().unwrap());
    assert!(
        !gateway
            .acp
            .home_dir()
            .join(".agents/skills/offline")
            .exists()
    );
    fs::remove_dir_all(root).unwrap();
    fs::remove_dir_all(gateway.acp.state_dir().join("skills/versions")).unwrap();
    package(source.path(), "offline", "2");
    let blocked = api
        .preview(json!({"action":"repair","name":"offline","revision":row["operation_id"]}))
        .await;
    assert_ne!(blocked["items"][0]["conflicts"], json!([]));
    assert!(!root.exists());
    package(source.path(), "offline", "1");
    let row = api.change(&row, json!({"action":"repair"})).await;
    assert_eq!(row["version"], "1");
    assert_eq!(row["issues"], json!([]));
    assert_eq!(
        fs::read_to_string(root.join("references/guide.md")).unwrap(),
        "1"
    );
    gateway.stop().await;
}

/// Use the embedded GUI and a real Gateway session. No installed agent or
/// account is needed and all placements remain in the test home.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires the built GUI and Playwright Chromium"]
async fn manage_local_skill_in_browser() {
    let gateway = start_test_gateway().await;
    let source = tempfile::tempdir().unwrap();
    let path = source.path().join("research-notes");
    fs::create_dir_all(path.join("references")).unwrap();
    fs::write(
        path.join("references/template.md"),
        "# 研究问题\n\n## 主要发现\n",
    )
    .unwrap();
    fs::write(path.join("SKILL.md"), "---\nname: research-notes\ndescription: 从文献中整理研究问题、主要发现和证据来源。\nmetadata:\n  version: \"1.0\"\n---\n\n# 研究笔记\n\n按模板记录主要发现。\n").unwrap();
    let mut browser = tokio::process::Command::new("node");
    browser
        .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../apps/gui"))
        .arg("tests/acp-skill-library-live.mjs")
        .env("SKILL_TEST_GATEWAY", format!("http://{}", gateway.addr))
        .env("SKILL_TEST_TOKEN", &gateway.token)
        .env("SKILL_TEST_SOURCE", &path)
        .env("SKILL_TEST_HOME", gateway.acp.home_dir())
        .kill_on_drop(true);
    let result = tokio::time::timeout(std::time::Duration::from_secs(90), browser.status()).await;
    gateway.stop().await;
    assert!(result.unwrap().unwrap().success());
}

impl Api {
    async fn install_candidate(&self, candidate: &Value) {
        let name = candidate["name"].as_str().unwrap();
        let preview = self
            .preview(json!({"action":"install","name":name,"candidate":candidate,"providers":[]}))
            .await;
        assert_eq!(preview["items"][0]["conflicts"], json!([]), "{preview}");
        assert_eq!(
            self.apply(name, &preview).await["items"][0]["status"],
            "applied"
        );
    }

    async fn workspace(&self) -> Value {
        let response = self
            .post("../workspaces", json!({"name":"Reproduction"}))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::CREATED);
        response.json().await.unwrap()
    }

    async fn download(&self, endpoint: &str, body: Value) -> Vec<u8> {
        let r = self.post(endpoint, body).send().await.unwrap();
        assert_eq!(r.status(), StatusCode::OK, "{}", r.text().await.unwrap());
        assert_eq!(r.headers()["content-type"], "application/zip");
        r.bytes().await.unwrap().to_vec()
    }

    fn import(&self, bytes: Vec<u8>) -> RequestBuilder {
        self.client
            .post(format!("{}/locks/import", self.base))
            .bearer_auth(&self.token)
            .header("Content-Type", "application/zip")
            .body(bytes)
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn reproduce_a_collection_offline_and_protect_project_edits() {
    use std::os::unix::fs::PermissionsExt;
    let first = start_test_gateway().await;
    let a = Api::new(first.addr, &first.token);
    let source = tempfile::tempdir().unwrap();
    for name in ["notes", "review"] {
        let path = source.path().join(name);
        package(&path, name, "1");
        fs::create_dir(path.join("scripts")).unwrap();
        let script = path.join("scripts/run.sh");
        fs::write(&script, "#!/bin/sh\necho demo\n").unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
        let candidates = a
            .request("resolve", json!({"source":{"local_dir":{"path":path}}}))
            .await;
        a.install_candidate(&candidates[0]).await;
    }
    let ledger = first.acp.state_dir().join("skills");
    let ledger_path = ledger.join("installs.json");
    let mut legacy: Value = serde_json::from_slice(&fs::read(&ledger_path).unwrap()).unwrap();
    legacy["version"] = json!(2);
    fs::write(&ledger_path, legacy.to_string()).unwrap();
    let names = json!(["review", "notes"]);
    let collection = a
        .request("collections", json!({"title":"Team","names":names}))
        .await;
    let lock = a.request("locks/export", json!({"names":names})).await;
    assert_eq!(
        fs::read_to_string(ledger.join("installs.v2.json")).unwrap(),
        legacy.to_string()
    );
    assert_eq!(collection["skills"], lock["skills"]);
    assert_eq!(lock["skills"][0]["name"], "notes");
    assert_eq!(lock["skills"][0]["executable"], json!(["scripts/run.sh"]));
    assert!(
        !lock
            .to_string()
            .contains(first.acp.home_dir().to_str().unwrap())
    );
    assert!(!lock.to_string().contains(source.path().to_str().unwrap()));
    let edit = json!({"id":collection["id"],"revision":collection["revision"],"title":"Team","names":["review"]});
    let changed = a.request("collections", edit.clone()).await;
    assert_eq!(changed["skills"].as_array().unwrap().len(), 1);
    assert_eq!(
        a.post("collections", edit).send().await.unwrap().status(),
        StatusCode::CONFLICT
    );
    let bundle = a.download("locks/bundle", json!({"names":names})).await;
    drop(source);
    first.stop().await;

    let second = start_test_gateway().await;
    let b = Api::new(second.addr, &second.token);
    let ws = b.workspace().await;
    let root = Path::new(ws["root_path"].as_str().unwrap());
    let file = root.join("autonomics-skills.lock.json");
    let shared = root.join(".agents/skills");
    let private = root.join(".claude/skills");
    let save = || {
        b.client
            .put(format!("{}/locks/project", b.base))
            .bearer_auth(&b.token)
            .json(&json!({"workspace_id":ws["id"],"lock":lock,"revision":null}))
    };
    let saved = save()
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(saved["lock"], lock);
    assert!(saved["revision"].is_string());
    assert_eq!(save().send().await.unwrap().status(), StatusCode::CONFLICT);
    assert_eq!(
        serde_json::from_slice::<Value>(&fs::read(file).unwrap()).unwrap(),
        lock
    );
    let mut restore =
        json!({"workspace_id":ws["id"],"lock":lock,"providers":["codex","claude-code"]});
    let missing = b.request("locks/check", restore.clone()).await;
    assert!(
        missing
            .as_array()
            .unwrap()
            .iter()
            .all(|r| r["status"] == "missing")
    );
    let unavailable = b.request("locks/preview", restore.clone()).await;
    assert!(
        unavailable["items"][0]["conflicts"][0]
            .as_str()
            .unwrap()
            .contains("notes")
    );
    let imported = b
        .import(bundle)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(imported["lock"], lock);
    restore["bundle_id"] = imported["bundle_id"].clone();
    let plan = b.request("locks/preview", restore.clone()).await;
    assert_eq!(plan["items"][0]["conflicts"], json!([]), "{plan}");
    assert!(!shared.exists() && !private.exists());
    let apply = json!({"plan_id":plan["plan_id"],"names":names});
    let result = b.request("apply", apply.clone()).await;
    assert!(
        result["items"]
            .as_array()
            .unwrap()
            .iter()
            .all(|r| r["status"] == "applied"),
        "{result}"
    );
    assert_eq!(
        b.request("apply", apply).await["items"][0]["status"],
        "unchanged"
    );
    let ready = b.request("locks/check", restore.clone()).await;
    assert!(
        ready
            .as_array()
            .unwrap()
            .iter()
            .all(|r| r["status"] == "ready"),
        "{ready}"
    );
    for directory in [&shared, &private] {
        for name in ["review", "notes"] {
            assert_eq!(
                fs::read_to_string(directory.join(name).join("references/guide.md")).unwrap(),
                "1"
            );
            assert_ne!(
                fs::metadata(directory.join(name).join("scripts/run.sh"))
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o111,
                0
            );
        }
    }
    assert!(b.inventory().await.is_empty());
    assert!(!second.acp.home_dir().join(".agents/skills/notes").exists());
    restore["providers"] = json!(["codex"]);
    let new_plan = b.request("locks/preview", restore.clone()).await;
    let script = private.join("notes/scripts/run.sh");
    fs::set_permissions(&script, fs::Permissions::from_mode(0o644)).unwrap();
    let outcome = b
        .request(
            "apply",
            json!({"plan_id":new_plan["plan_id"],"names":["notes","review"]}),
        )
        .await;
    assert_eq!(outcome["items"][0]["status"], "failed");
    assert_eq!(outcome["items"][1]["status"], "applied");
    assert!(script.exists() && !private.join("review").exists());
    let checked = b.request("locks/check", restore.clone()).await;
    assert_eq!(checked[0]["status"], "modified");
    let plan = b.request("locks/preview", restore).await;
    assert_ne!(plan["items"][0]["conflicts"], json!([]));
    assert_eq!(plan["items"][1]["conflicts"], json!([]));
    second.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn share_a_draft_through_the_regular_installer_and_reject_unsafe_restores() {
    let first = start_test_gateway().await;
    let a = Api::new(first.addr, &first.token);
    let draft = a
        .request(
            "studio",
            json!({"action":"create","name":"demo","description":"Summarize the selected text."}),
        )
        .await;
    assert_eq!(draft["errors"], json!([]), "{draft}");
    let revision = json!({"name":"demo","revision":draft["revision"]});
    let archive = a.download("studio/export", revision.clone()).await;
    let candidate = a.request("studio/package", revision).await;
    a.install_candidate(&candidate).await;
    let upstream = a.inventory().await.remove(0);
    let fork=a.request("studio",json!({"action":"create","name":"demo-edit","from":"demo","revision":upstream["operation_id"]})).await;
    assert_eq!(fork["upstream"]["name"], "demo");
    assert_eq!(fork["upstream"]["digest"], upstream["digest"]);
    first.stop().await;

    let second = start_test_gateway().await;
    let b = Api::new(second.addr, &second.token);
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("demo.zip");
    fs::write(&path, archive).unwrap();
    let candidates = b
        .request("resolve", json!({"source":{"archive":{"path":path}}}))
        .await;
    b.install_candidate(&candidates[0]).await;
    assert_eq!(b.inventory().await[0]["digest"], upstream["digest"]);
    let ws = b.workspace().await;
    let root = Path::new(ws["root_path"].as_str().unwrap());
    let lock = b.request("locks/export", json!({"names":["demo"]})).await;
    let request = json!({"workspace_id":ws["id"],"lock":lock,"providers":["codex"]});
    let mut wrong = request.clone();
    wrong["lock"]["skills"][0]["digest"] = json!("0".repeat(64));
    let mismatch = b.request("locks/preview", wrong).await;
    assert_eq!(mismatch["items"][0]["name"], "demo");
    assert_ne!(mismatch["items"][0]["conflicts"], json!([]));
    let plan = b.request("locks/preview", request.clone()).await;
    assert!(
        plan["items"][0]["warnings"][0]
            .as_str()
            .unwrap()
            .contains("global")
    );
    std::os::unix::fs::symlink(temp.path(), root.join(".agents")).unwrap();
    assert_eq!(
        b.post("apply", json!({"names":["demo"],"plan_id":plan["plan_id"]}))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::CONFLICT
    );
    assert_eq!(
        b.request("locks/check", request).await[0]["status"],
        "blocked"
    );
    assert!(!temp.path().join("skills").exists());
    assert_eq!(b.inventory().await[0]["digest"], upstream["digest"]);
    second.stop().await;
}
