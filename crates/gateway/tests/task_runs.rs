//! Gateway-owned runs with a deterministic external ACP process.
#![cfg(unix)]

use gateway::testing::{TEST_TIMEOUT, TestGateway, start_test_gateway};
use reqwest::{Client, StatusCode};
use serde_json::{Value, json};
use uuid::Uuid;

async fn fixture(daemon: &TestGateway) -> Value {
    let script = r#"
        read -r init
        if test -f "$PROBE/hold"; then
            touch "$PROBE/starting"
            while test -f "$PROBE/hold"; do sleep 0.02; done
        fi
        echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{}}}'
        read -r new
        echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"task","models":{"currentModelId":"test-model","availableModels":[{"modelId":"test-model","name":"Test"}]}}}'
        read -r prompt || exit 0
        touch "$PROBE/submitted"
        case "$prompt" in
            *wait_for_cancel*)
                read -r cancel
                echo '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"cancelled"}}'
                ;;
            *unknown_reason*)
                echo '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"unrecognized"}}'
                ;;
            *)
                echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"task","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"report"}}}}'
                echo '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}'
                ;;
        esac
        cat >/dev/null
    "#;
    let harness = daemon
        .acp
        .create_harness(
            &serde_json::from_value(json!({
                "name":"tasks", "command":"sh","args":["-c",script],
                "env":{"PROBE":daemon.acp.home_dir()}
            }))
            .unwrap(),
        )
        .await
        .unwrap();
    let workspace = daemon
        .acp
        .workspaces()
        .create(&serde_json::from_value(json!({"name":"Tasks"})).unwrap())
        .await
        .unwrap();
    json!({"objective":"prepare report","harness_id":harness.id,"workspace_id":workspace.id})
}

async fn wait(daemon: &TestGateway, url: &str, status: &str) -> Value {
    let http = Client::new();
    tokio::time::timeout(TEST_TIMEOUT, async {
        loop {
            let task: Value = http
                .get(url)
                .bearer_auth(&daemon.token)
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap()
                .json()
                .await
                .unwrap();
            if task["current"]["status"] == status {
                return task;
            }
            assert_eq!(task["status"], "executing", "{task}");
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_put_runs_once_and_retains_result_without_session() {
    let daemon = start_test_gateway().await;
    let input = fixture(&daemon).await;
    let url = format!("http://{}/api/v1/tasks/{}", daemon.addr, Uuid::new_v4());
    let http = Client::new();
    let put = || {
        http.put(&url)
            .bearer_auth(&daemon.token)
            .json(&input)
            .send()
    };
    let (a, b) = tokio::join!(put(), put());
    for response in [a, b] {
        response.unwrap().error_for_status().unwrap();
    }
    let task = wait(&daemon, &url, "succeeded").await;
    assert_eq!(task["status"], "needs_review");
    let run = &task["current"];
    assert_eq!(run["result"]["assistant_text"], "report");
    assert_eq!(run["model"], "test-model");
    let sessions = daemon.acp.list_sessions().await.unwrap();
    assert_eq!(sessions.len(), 1);
    let session = &sessions[0].id;
    assert_eq!(run["binding"]["session_id"], *session);
    let detail = daemon.acp.get_session(session).await.unwrap();
    assert!(detail.events.iter().any(|event| event.kind == "turn_end"
        && event.turn_id.as_deref() == run["binding"]["turn_id"].as_str()));
    daemon.acp.delete_session(session).await.unwrap();
    assert_eq!(wait(&daemon, &url, "succeeded").await, task);
    let mut changed = input;
    changed["objective"] = json!("other");
    assert_eq!(
        http.put(&url)
            .bearer_auth(&daemon.token)
            .json(&changed)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::CONFLICT
    );
    daemon.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cancellation_targets_one_attempt_and_retry_keeps_history() {
    let daemon = start_test_gateway().await;
    let mut input = fixture(&daemon).await;
    input["objective"] = json!("wait_for_cancel");
    let base = format!("http://{}/api/v1/tasks", daemon.addr);
    let url = format!("{base}/{}", Uuid::new_v4());
    let http = Client::new();
    let put = |url: String| http.put(url).bearer_auth(&daemon.token).json(&input).send();
    put(url.clone()).await.unwrap().error_for_status().unwrap();
    let task = wait(&daemon, &url, "running").await;
    let run = task["current"]["id"].as_str().unwrap();
    assert_eq!(
        put(format!("{base}/{}", Uuid::new_v4()))
            .await
            .unwrap()
            .status(),
        StatusCode::CONFLICT
    );
    let post = |run: &str, action: &str| {
        http.post(format!("{url}/runs/{run}/{action}"))
            .bearer_auth(&daemon.token)
            .send()
    };
    post(run, "cancel")
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    let cancelled = wait(&daemon, &url, "cancelled").await;
    assert!(cancelled["current"]["cancel_requested_at"].is_number());
    post(run, "retry")
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    let retry = wait(&daemon, &url, "running").await;
    assert_eq!(retry["history"][0], cancelled["current"]);
    assert_eq!(retry["current"]["attempt"], 2);
    assert_eq!(
        post(run, "cancel").await.unwrap().status(),
        StatusCode::CONFLICT
    );
    post(retry["current"]["id"].as_str().unwrap(), "cancel")
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    wait(&daemon, &url, "cancelled").await;
    daemon.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn unknown_outcome_requires_explicit_reconciliation() {
    let daemon = start_test_gateway().await;
    let mut input = fixture(&daemon).await;
    input["objective"] = json!("unknown_reason");
    let url = format!("http://{}/api/v1/tasks/{}", daemon.addr, Uuid::new_v4());
    let http = Client::new();
    http.put(&url)
        .bearer_auth(&daemon.token)
        .json(&input)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    let task = wait(&daemon, &url, "unknown").await;
    assert_eq!(task["status"], "needs_reconciliation");
    let run = task["current"]["id"].as_str().unwrap();
    let action = |name: &str| {
        http.post(format!("{url}/runs/{run}/{name}"))
            .bearer_auth(&daemon.token)
    };
    assert_eq!(
        action("retry").send().await.unwrap().status(),
        StatusCode::CONFLICT
    );
    let note = json!({"confirmed_stopped":true,"note":"checked output and process"});
    let resolved: Value = action("reconcile")
        .json(&note)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(resolved["current"]["status"], "abandoned");
    assert_eq!(resolved["current"]["reconciliation"], note["note"]);
    assert_eq!(resolved["current"]["result"]["stop_reason"], "unrecognized");
    daemon.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cancelling_during_startup_never_sends_the_prompt() {
    let daemon = start_test_gateway().await;
    let input = fixture(&daemon).await;
    let probe = daemon.acp.home_dir();
    std::fs::write(probe.join("hold"), "").unwrap();
    let url = format!("http://{}/api/v1/tasks/{}", daemon.addr, Uuid::new_v4());
    let http = Client::new();
    let task: Value = http
        .put(&url)
        .bearer_auth(&daemon.token)
        .json(&input)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let run = task["current"]["id"].as_str().unwrap();
    tokio::time::timeout(TEST_TIMEOUT, async {
        while !probe.join("starting").exists() {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        http.post(format!("{url}/runs/{run}/cancel"))
            .bearer_auth(&daemon.token)
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap();
        std::fs::remove_file(probe.join("hold")).unwrap();
        while !daemon.acp.list_sessions().await.unwrap().is_empty() {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    assert!(!probe.join("submitted").exists());
    wait(&daemon, &url, "cancelled").await;
    daemon.stop().await;
}

async fn send(request: reqwest::RequestBuilder, token: &str, expected: StatusCode) -> Value {
    let response = request.bearer_auth(token).send().await.unwrap();
    let status = response.status();
    let body = response.text().await.unwrap();
    assert_eq!(status, expected, "{body}");
    serde_json::from_str(&body).unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn goal_review_handoff_and_revised_criteria_survive_session_deletion() {
    let daemon = start_test_gateway().await;
    let http = Client::new();
    let token = &daemon.token;
    let base = format!("http://{}/api/v1", daemon.addr);
    let goal_id = Uuid::new_v4();
    let criterion = Uuid::new_v4();
    let goal = format!("{base}/goals/{goal_id}");
    let task_id = Uuid::new_v4();
    let task = format!("{base}/tasks/{task_id}");
    let ok = |request| send(request, token, StatusCode::OK);
    let conflict = |request| send(request, token, StatusCode::CONFLICT);
    let command = |version: u64, action: Value| {
        http.post(format!("{goal}/actions"))
            .json(&json!({"version":version,"reviewer":"user","action":action}))
    };
    let close = || json!({"kind":"close"});
    let definition = json!({
        "objective":"verify report", "constraints":["preserve configuration"],
        "criteria":[{"id":criterion,"description":"report is reproducible"}]
    });
    ok(http.put(&goal).json(&definition)).await;
    let mut input = fixture(&daemon).await;
    let other = daemon
        .acp
        .create_harness(
            &serde_json::from_value(json!({
                "name":"second", "command":"sh","args":["-c",r#"
            read -r init
            echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{}}}'
            read -r new
            echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"second"}}'
            read -r prompt
            printf '%s' "$prompt" > "$CAPTURE"
            echo '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}'
            cat >/dev/null
        "#], "env":{"CAPTURE":daemon.acp.home_dir().join("handoff")}
            }))
            .unwrap(),
        )
        .await
        .unwrap();
    input["goal_id"] = json!(goal_id);
    input["allowed_harness_ids"] = json!([other.id]);
    ok(http.put(&task).json(&input)).await;
    let first = wait(&daemon, &task, "succeeded").await;
    let first_id = first["current"]["id"].as_str().unwrap();
    let run = format!("{task}/runs/{first_id}");
    let accept = |run_id: &str| {
        json!({"kind":"accept","criterion_id":criterion,"task_id":task_id,
        "run_id":run_id,"note":"verified the split"})
    };
    conflict(command(1, accept(first_id))).await;
    conflict(command(1, close())).await;
    let returned = ok(http.post(format!("{run}/review")).json(&json!({
        "version":first["version"],"decision":"return","reviewer":"user","note":"private review"
    })))
    .await;
    assert_eq!(returned["status"], "changes_requested");
    let checkpoint = |version: &Value| {
        http.put(format!("{run}/checkpoint")).json(&json!({
            "version":version,"checkpoint":{"completed":["baseline"],"pending":["verify split"]}
        }))
    };
    conflict(checkpoint(&first["version"])).await;
    let saved = ok(checkpoint(&returned["version"])).await;
    let resume = |harness: &str, confirmed: bool| {
        http.post(format!("{run}/continue")).json(&json!({
        "version":saved["version"],"harness_id":harness, "confirmed_workspace_id":input["workspace_id"],
        "confirm_share":confirmed
    }))
    };
    conflict(resume("not-allowed", true)).await;
    conflict(resume(&other.id, false)).await;
    ok(command(1, json!({"kind":"pause"}))).await;
    conflict(resume(&other.id, true)).await;
    conflict(command(1, json!({"kind":"resume"}))).await;
    ok(command(2, json!({"kind":"resume"}))).await;
    ok(resume(&other.id, true)).await;
    let second = wait(&daemon, &task, "succeeded").await;
    assert_eq!(second["history"][0], saved["current"]);
    assert_eq!(second["current"]["harness_id"], other.id);
    let wire = std::fs::read_to_string(daemon.acp.home_dir().join("handoff")).unwrap();
    assert!(wire.contains("verify split") && wire.contains("preserve configuration"));
    assert!(!wire.contains("private review"));
    let second_id = second["current"]["id"].as_str().unwrap();
    let review = |evidence: Value| {
        http.post(format!("{task}/runs/{second_id}/review")).json(&json!({
        "version":second["version"],"decision":"accept","reviewer":"user","note":"checked","evidence":evidence
    }))
    };
    send(review(Value::Null), token, StatusCode::BAD_REQUEST).await;
    let accepted = ok(review(json!("split manifest v2"))).await;
    assert_eq!(accepted["status"], "accepted");
    conflict(command(3, accept(first_id))).await;
    let verified = ok(command(3, accept(second_id))).await;
    assert_eq!(verified["status"], "active");
    assert_eq!(
        verified["history"][2]["evidence_sha256"],
        accepted["current"]["review"]["evidence_sha256"]
    );
    for session in daemon.acp.list_sessions().await.unwrap() {
        daemon.acp.delete_session(&session.id).await.unwrap();
    }
    let revised = ok(command(
        4,
        json!({"kind":"revise","criterion_id":criterion,"description":"verify manifest v2"}),
    ))
    .await;
    assert_eq!(revised["criteria"][0]["revision"], 2);
    assert!(revised["criteria"][0]["accepted_at_version"].is_null());
    conflict(command(5, close())).await;
    ok(command(5, accept(second_id))).await;
    let closed = ok(command(6, close())).await;
    assert_eq!(closed["status"], "closed");
    assert_eq!(closed["history"][2]["criterion_revision"], 1);
    assert_eq!(closed["history"][4]["criterion_revision"], 2);
    assert_eq!(ok(http.get(&goal)).await, closed);
    assert_eq!(ok(http.put(&goal).json(&definition)).await, closed);
    assert_eq!(
        ok(http.get(format!("{base}/tasks?goal_id={goal_id}"))).await,
        json!([accepted])
    );
    conflict(
        http.put(format!("{base}/tasks/{}", Uuid::new_v4()))
            .json(&input),
    )
    .await;
    daemon.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn pause_during_harness_startup_blocks_dispatch_until_explicit_retry() {
    let daemon = start_test_gateway().await;
    let mut input = fixture(&daemon).await;
    let http = Client::new();
    let base = format!("http://{}/api/v1", daemon.addr);
    let goal_id = Uuid::new_v4();
    let goal = format!("{base}/goals/{goal_id}");
    let task = format!("{base}/tasks/{}", Uuid::new_v4());
    let token = &daemon.token;
    let ok = |request| send(request, token, StatusCode::OK);
    let action = |version: u64, kind: &str| {
        http.post(format!("{goal}/actions"))
            .json(&json!({"version":version,"reviewer":"user","action":{"kind":kind}}))
    };
    input["goal_id"] = json!(goal_id);
    send(http.put(&task).json(&input), token, StatusCode::NOT_FOUND).await;
    ok(http.put(&goal).json(&json!({
        "objective":"test","criteria":[{"id":Uuid::new_v4(),"description":"check"}]
    })))
    .await;
    let probe = daemon.acp.home_dir();
    std::fs::write(probe.join("hold"), "").unwrap();
    let created = ok(http.put(&task).json(&input)).await;
    tokio::time::timeout(TEST_TIMEOUT, async {
        while !probe.join("starting").exists() {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    ok(action(1, "pause")).await;
    std::fs::remove_file(probe.join("hold")).unwrap();
    let stopped = wait(&daemon, &task, "failed").await;
    assert!(stopped["current"]["binding"].is_null());
    assert!(!probe.join("submitted").exists());
    let run = created["current"]["id"].as_str().unwrap();
    let retry = || http.post(format!("{task}/runs/{run}/retry"));
    send(retry(), token, StatusCode::CONFLICT).await;
    ok(action(2, "resume")).await;
    ok(retry()).await;
    let finished = wait(&daemon, &task, "succeeded").await;
    assert_eq!(finished["history"][0], stopped["current"]);
    daemon.stop().await;
}
