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
            *ask_twice*)
                echo '{"jsonrpc":"2.0","id":"permission","method":"session/request_permission","params":{"sessionId":"task","toolCall":{"toolCallId":"tc","title":"Run tests","kind":"execute"},"options":[{"optionId":"allow","name":"Allow once","kind":"allow_once"}]}}'
                read -r answer
                case "$answer" in
                    *'"optionId":"allow"'* ) ;;
                    *'"cancelled"'* )
                        echo '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"cancelled"}}'
                        cat >/dev/null
                        exit 0 ;;
                    *) exit 1 ;;
                esac
                echo '{"jsonrpc":"2.0","id":"ask","method":"elicitation/create","params":{"sessionId":"task","mode":"form","message":"Which tests?","requestedSchema":{"type":"object","properties":{"answer":{"type":"string"}},"required":["answer"]}}}'
                read -r answer
                case "$answer" in *'"answer":"unit"'* ) ;; *) exit 1 ;; esac
                echo '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}'
                ;;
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
    let http = Client::new();
    let base = format!("http://{}/api/v1", daemon.addr);
    let goal = Uuid::new_v4();
    send(
        http.put(format!("{base}/projects")).json(&json!({
            "revision":0,"projects":[{"id":"p","name":"Project","workspaceId":workspace.id}]
        })),
        &daemon.token,
        StatusCode::OK,
    )
    .await;
    send(http.put(format!("{base}/goals/{goal}")).json(&json!({
        "project_id":"p","objective":"Research","criteria":[{"id":Uuid::new_v4(),"description":"report"}]
    })), &daemon.token, StatusCode::OK).await;
    json!({"objective":"prepare report","harness_id":harness.id,"workspace_id":workspace.id,"goal_id":goal})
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
            assert!(
                matches!(task["status"].as_str(), Some("scheduled" | "executing")),
                "{task}"
            );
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
        "project_id":"p","objective":"verify report", "constraints":["preserve configuration"],
        "criteria":[{"id":criterion,"description":"report is reproducible"}]
    });
    let mut input = fixture(&daemon).await;
    ok(http.put(&goal).json(&definition)).await;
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
    conflict(
        http.delete(&task)
            .json(&json!({"version":accepted["version"]})),
    )
    .await;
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
        "project_id":"p","objective":"test","criteria":[{"id":Uuid::new_v4(),"description":"check"}]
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

async fn inbox_item(daemon: &TestGateway, kind: &str) -> Value {
    let http = Client::new();
    let url = format!("http://{}/api/v1/inbox", daemon.addr);
    tokio::time::timeout(TEST_TIMEOUT, async {
        loop {
            let inbox = send(http.get(&url), &daemon.token, StatusCode::OK).await;
            if let Some(entry) = inbox.as_array().unwrap().iter().find(|e| e["kind"] == kind) {
                return entry.clone();
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn inbox_resolves_only_the_current_turn_and_request_and_read_is_not_acceptance() {
    let daemon = start_test_gateway().await;
    let http = Client::new();
    let mut input = fixture(&daemon).await;
    input["objective"] = json!("ask_twice");
    let base = format!("http://{}/api/v1", daemon.addr);
    let id = Uuid::new_v4();
    let url = format!("{base}/tasks/{id}");
    let token = &daemon.token;
    let ok = |req| send(req, token, StatusCode::OK);
    ok(http.put(&url).json(&input)).await;
    let running = wait(&daemon, &url, "running").await;
    let run = running["current"]["id"].as_str().unwrap();
    let permission = inbox_item(&daemon, "permission").await;
    let request_id = &permission["request"]["request_id"];
    let decision = |attempt: &str, version: &Value, request: &Value, choice: Value| {
        http.post(format!("{base}/inbox/{id}/{attempt}/decision"))
            .bearer_auth(token)
            .json(&json!({"version":version,"request_id":request,"decision":choice}))
            .send()
    };
    let allow = || json!({"outcome":"selected","option_id":"allow"});
    let version = &permission["version"];
    assert_eq!(
        decision(run, &json!(0), request_id, allow())
            .await
            .unwrap()
            .status(),
        StatusCode::CONFLICT
    );
    assert_eq!(
        decision(&Uuid::new_v4().to_string(), version, request_id, allow())
            .await
            .unwrap()
            .status(),
        StatusCode::CONFLICT
    );
    assert_eq!(
        decision(
            run,
            version,
            request_id,
            json!({"outcome":"selected","option_id":"forged"})
        )
        .await
        .unwrap()
        .status(),
        StatusCode::BAD_REQUEST
    );
    let mark = |item: &Value| {
        http.put(format!("{base}/inbox/{id}/{run}/read")).bearer_auth(token)
        .json(&json!({"version":item["version"],"request_id":item["request"]["request_id"],"read":true})).send()
    };
    assert_eq!(
        mark(&permission).await.unwrap().status(),
        StatusCode::NO_CONTENT
    );
    assert_eq!(inbox_item(&daemon, "permission").await["read"], true);
    assert_eq!(
        decision(run, version, request_id, allow())
            .await
            .unwrap()
            .status(),
        StatusCode::NO_CONTENT
    );
    let question = inbox_item(&daemon, "question").await;
    assert_eq!(question["read"], false);
    assert_eq!(
        decision(run, version, request_id, allow())
            .await
            .unwrap()
            .status(),
        StatusCode::CONFLICT
    );
    assert_eq!(
        decision(
            run,
            &question["version"],
            &question["request"]["request_id"],
            json!({"outcome":"answered","content":{"answer":"unit"}})
        )
        .await
        .unwrap()
        .status(),
        StatusCode::NO_CONTENT
    );
    let review = inbox_item(&daemon, "review").await;
    assert_eq!(
        mark(&review).await.unwrap().status(),
        StatusCode::NO_CONTENT
    );
    assert_eq!(inbox_item(&daemon, "review").await["read"], true);
    assert_eq!(ok(http.get(&url)).await["status"], "needs_review");
    ok(http.post(format!("{url}/runs/{run}/review")).json(&json!({"version":review["version"],"reviewer":"user","decision":"accept","note":"verified","evidence":"tests"}))).await;
    assert_eq!(ok(http.get(format!("{base}/inbox"))).await, json!([]));
    daemon.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn one_shot_waits_for_workspace_and_cancelled_schedule_never_launches() {
    let daemon = start_test_gateway().await;
    let http = Client::new();
    let mut input = fixture(&daemon).await;
    let base = format!("http://{}/api/v1/tasks", daemon.addr);
    let url = || format!("{base}/{}", Uuid::new_v4());
    let scheduled = url();
    let cancelled = url();
    let immediate = url();
    let ok = |req| send(req, &daemon.token, StatusCode::OK);
    let due = chrono::Utc::now().timestamp_millis() + 1000;
    input["scheduled_at"] = json!(due);
    let plan = ok(http.put(&scheduled).json(&input)).await;
    assert_eq!(plan["status"], "scheduled");
    let other = ok(http.put(&cancelled).json(&input)).await;
    let cancel = |url: &str, task: &Value| {
        http.post(format!(
            "{url}/runs/{}/cancel",
            task["current"]["id"].as_str().unwrap()
        ))
    };
    ok(cancel(&cancelled, &other)).await;
    assert!(daemon.acp.list_sessions().await.unwrap().is_empty());
    let mut blocking = input.clone();
    blocking["scheduled_at"] = Value::Null;
    blocking["objective"] = json!("wait_for_cancel");
    let active = ok(http.put(&immediate).json(&blocking)).await;
    wait(&daemon, &immediate, "running").await;
    tokio::time::sleep(std::time::Duration::from_millis(1100)).await;
    assert_eq!(ok(http.get(&scheduled)).await, plan);
    ok(cancel(&immediate, &active)).await;
    let completed = wait(&daemon, &scheduled, "succeeded").await;
    assert_eq!(completed["current"]["id"], plan["current"]["id"]);
    assert_eq!(ok(http.put(&scheduled).json(&input)).await, completed);
    assert_eq!(ok(http.get(&cancelled)).await["status"], "cancelled");
    assert_eq!(daemon.acp.list_sessions().await.unwrap().len(), 2);
    send(
        http.put(url()).json(&input),
        &daemon.token,
        StatusCode::BAD_REQUEST,
    )
    .await;
    daemon.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn missed_schedule_survives_restart_until_confirmed_exactly_once() {
    let daemon = start_test_gateway().await;
    let mut input = fixture(&daemon).await;
    let id = Uuid::new_v4();
    let http = Client::new();
    input["scheduled_at"] = json!(chrono::Utc::now().timestamp_millis() + 1000);
    let task = send(
        http.put(format!("http://{}/api/v1/tasks/{id}", daemon.addr))
            .json(&input),
        &daemon.token,
        StatusCode::OK,
    )
    .await;
    let run = task["current"]["id"].as_str().unwrap();
    let daemon = daemon
        .restart_after(std::time::Duration::from_millis(1050))
        .await;
    let missed = inbox_item(&daemon, "missed_schedule").await;
    assert_eq!(missed["run_id"], run);
    assert!(daemon.acp.list_sessions().await.unwrap().is_empty());
    let read = http
        .put(format!(
            "http://{}/api/v1/inbox/{id}/{run}/read",
            daemon.addr
        ))
        .bearer_auth(&daemon.token)
        .json(&json!({"version":missed["version"],"read":true}))
        .send()
        .await
        .unwrap();
    assert_eq!(read.status(), StatusCode::NO_CONTENT);
    let daemon = daemon.restart_after(std::time::Duration::ZERO).await;
    assert_eq!(inbox_item(&daemon, "missed_schedule").await["read"], true);
    let url = format!("http://{}/api/v1/tasks/{id}", daemon.addr);
    let confirm = |version: &Value| {
        http.post(format!("{url}/runs/{run}/confirm"))
            .bearer_auth(&daemon.token)
            .json(&json!({"version":version}))
            .send()
    };
    assert_eq!(
        confirm(&task["version"]).await.unwrap().status(),
        StatusCode::CONFLICT
    );
    let (a, b) = tokio::join!(confirm(&missed["version"]), confirm(&missed["version"]));
    let statuses = [a.unwrap().status(), b.unwrap().status()];
    assert!(statuses.contains(&StatusCode::OK) && statuses.contains(&StatusCode::CONFLICT));
    wait(&daemon, &url, "succeeded").await;
    assert_eq!(inbox_item(&daemon, "review").await["read"], false);
    assert_eq!(daemon.acp.list_sessions().await.unwrap().len(), 1);
    daemon.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn permission_from_previous_attempt_cannot_authorize_retry() {
    let daemon = start_test_gateway().await;
    let http = Client::new();
    let base = format!("http://{}/api/v1", daemon.addr);
    let id = Uuid::new_v4();
    let task = format!("{base}/tasks/{id}");
    let mut input = fixture(&daemon).await;
    input["objective"] = json!("ask_twice");
    let ok = |request| send(request, &daemon.token, StatusCode::OK);
    ok(http.put(&task).json(&input)).await;
    let reply = |item: &Value, request: &Value, decision: Value| {
        let run = item["run_id"].as_str().unwrap();
        http.post(format!("{base}/inbox/{id}/{run}/decision"))
            .bearer_auth(&daemon.token)
            .json(&json!({"version":item["version"],"request_id":request,"decision":decision}))
            .send()
    };
    wait(&daemon, &task, "running").await;
    let first = inbox_item(&daemon, "permission").await;
    let request = &first["request"]["request_id"];
    assert_eq!(
        reply(&first, request, json!({"outcome":"cancelled"}))
            .await
            .unwrap()
            .status(),
        StatusCode::NO_CONTENT
    );
    wait(&daemon, &task, "cancelled").await;
    let old_run = first["run_id"].as_str().unwrap();
    ok(http.post(format!("{task}/runs/{old_run}/retry"))).await;
    wait(&daemon, &task, "running").await;
    let second = inbox_item(&daemon, "permission").await;
    assert_ne!(first["run_id"], second["run_id"]);
    assert_ne!(request, &second["request"]["request_id"]);
    let allow = || json!({"outcome":"selected","option_id":"allow"});
    for item in [&first, &second] {
        assert_eq!(
            reply(item, request, allow()).await.unwrap().status(),
            StatusCode::CONFLICT
        );
    }
    assert_eq!(inbox_item(&daemon, "permission").await, second);
    assert_eq!(
        reply(
            &second,
            &second["request"]["request_id"],
            json!({"outcome":"cancelled"})
        )
        .await
        .unwrap()
        .status(),
        StatusCode::NO_CONTENT
    );
    wait(&daemon, &task, "cancelled").await;
    daemon.stop().await;
}

#[tokio::test]
async fn project_owns_goals_and_supplies_the_only_task_workspace() {
    let daemon = start_test_gateway().await;
    let mut input = fixture(&daemon).await;
    let base = format!("http://{}/api/v1", daemon.addr);
    let http = Client::new();
    let token = &daemon.token;
    let ok = |request| send(request, token, StatusCode::OK);
    let url = format!("{base}/tasks/{}", Uuid::new_v4());
    let ws = input
        .as_object_mut()
        .unwrap()
        .remove("workspace_id")
        .unwrap();
    let mut bad = input.clone();
    bad["goal_id"] = Value::Null;
    send(http.put(&url).json(&bad), token, StatusCode::BAD_REQUEST).await;
    bad = input.clone();
    bad["workspace_id"] = json!("foreign");
    send(http.put(&url).json(&bad), token, StatusCode::CONFLICT).await;
    for project in [Value::Null, json!("unknown")] {
        send(http.put(format!("{base}/goals/{}",Uuid::new_v4())).json(&json!({
            "project_id":project,"objective":"test","criteria":[{"id":Uuid::new_v4(),"description":"check"}]
        })),token,StatusCode::BAD_REQUEST).await;
    }
    let task = ok(http.put(&url).json(&input)).await;
    assert_eq!(task["input"]["workspace_id"], ws);
    wait(&daemon, &url, "succeeded").await;
    assert_eq!(
        ok(http.put(&url).json(&input)).await["current"]["id"],
        task["current"]["id"]
    );
    for path in ["goals", "tasks", "inbox"] {
        assert_eq!(
            ok(http.get(format!("{base}/{path}?project_id=p")))
                .await
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            ok(http.get(format!("{base}/{path}?project_id=foreign"))).await,
            json!([])
        );
    }
    ok(http.put(format!("{base}/projects")).json(&json!({
        "revision":1,"projects":[{"id":"p","name":"Project","workspaceId":ws,"archived":true}]
    })))
    .await;
    send(
        http.put(format!("{base}/tasks/{}", Uuid::new_v4()))
            .json(&input),
        token,
        StatusCode::CONFLICT,
    )
    .await;
    send(
        http.put(format!("{base}/projects")).json(&json!({
            "revision":2,"projects":[],"deleteArchivedIds":["p"]
        })),
        token,
        StatusCode::BAD_REQUEST,
    )
    .await;
    daemon.stop().await;
}

async fn project_rpc(daemon: &TestGateway, grant: &str, name: &str, args: Value) -> Value {
    let (method, params) = if name == "tools/list" {
        (name, json!({}))
    } else {
        ("tools/call", json!({"name":name,"arguments":args}))
    };
    let response: Value = Client::new()
        .post(format!(
            "http://{}/mcp-relay/builtin/autonomics-research/mcp",
            daemon.addr
        ))
        .bearer_auth(grant)
        .json(&json!({"jsonrpc":"2.0","id":1,"method":method,"params":params}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(response["error"].is_null(), "{response}");
    response["result"].clone()
}

fn payload(result: Value) -> Value {
    assert_eq!(result["isError"], false, "{result}");
    serde_json::from_str(result["content"][0]["text"].as_str().unwrap()).unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn project_session_creates_work_and_only_bound_turn_reports_progress() {
    let daemon = start_test_gateway().await;
    let input = fixture(&daemon).await;
    let probe = daemon.acp.home_dir();
    let script = r#"
        IFS= read -r init
        echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{"mcpCapabilities":{"http":true}}}}'
        IFS= read -r open
        echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"worker"}}'
        IFS= read -r prompt
        printf '%s' "$prompt" > "$PROBE/prompt.tmp"
        mv "$PROBE/prompt.tmp" "$PROBE/prompt"
        while ! test -f "$PROBE/finish"; do sleep 0.03; done
        echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"worker","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"done"}}}}'
        echo '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}'
        cat >/dev/null
    "#;
    let harness = daemon
        .acp
        .create_harness(
            &serde_json::from_value(json!({
                "name":"project bridge","command":"sh","args":["-c",script],"env":{"PROBE":probe},
                "attach_mcp":true,"mcp_access":"full"
            }))
            .unwrap(),
        )
        .await
        .unwrap();
    let session=daemon.acp.create_session(serde_json::from_value(json!({
        "harness_id":harness.id,"workspace_id":input["workspace_id"],"attach_mcp":true,"mcp_access":"read_only"
    })).unwrap()).await.unwrap().summary.id;
    let grant = daemon
        .acp
        .relay()
        .grants
        .grant(
            &session,
            std::collections::BTreeSet::from([acp::mcp::relay::RelayTarget::Builtin(
                acp::mcp::relay::BUILTIN_RESEARCH.into(),
            )]),
        )
        .await
        .unwrap();
    let call = |name, args| project_rpc(&daemon, &grant, name, args);
    let list = call("tools/list", json!({})).await;
    let has = |name: &str| {
        list["tools"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["name"] == name)
    };
    assert!(has("project_work") && !has("project_create_goal") && !has("project_create_task"));
    let goal = Uuid::new_v4();
    let definition = json!({"goal_id":goal,"objective":"Release report","criteria":["Show baseline"],"constraints":["Offline only"]});
    assert_eq!(
        call("project_create_goal", definition.clone()).await["isError"],
        true
    );
    for access in [acp::McpAccessMode::Curate, acp::McpAccessMode::Full] {
        daemon
            .acp
            .update_session(
                &session,
                acp::UpdateSessionRequest {
                    mcp_access: Some(access),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        let created = payload(call("project_create_goal", definition.clone()).await);
        assert_eq!(created["project_id"], "p");
        if access == acp::McpAccessMode::Curate {
            assert_eq!(
                call(
                    "project_create_task",
                    json!({"task_id":Uuid::new_v4(),"goal_id":goal,"objective":"blocked"})
                )
                .await["isError"],
                true
            );
        }
    }
    let id = Uuid::new_v4();
    let create = json!({"task_id":id,"goal_id":goal,"objective":"Check scores"});
    let http = Client::new();
    let base = format!("http://{}/api/v1", daemon.addr);
    let other = daemon
        .acp
        .workspaces()
        .create(&serde_json::from_value(json!({"name":"Other"})).unwrap())
        .await
        .unwrap();
    send(http.put(format!("{base}/projects")).json(&json!({
        "revision":1,"projects":[{"id":"p","name":"Project","workspaceId":input["workspace_id"]},
            {"id":"q","name":"Other","workspaceId":other.id}]
    })),&daemon.token,StatusCode::OK).await;
    let foreign = Uuid::new_v4();
    send(http.put(format!("{base}/goals/{foreign}")).json(&json!({
        "project_id":"q","objective":"Foreign goal","criteria":[{"id":Uuid::new_v4(),"description":"foreign"}]
    })), &daemon.token, StatusCode::OK).await;
    let overview = payload(call("project_work", json!({})).await);
    assert_eq!(overview["goals"].as_array().unwrap().len(), 2);
    assert!(!overview.to_string().contains("Foreign goal"));
    assert_eq!(
        call("project_work", json!({"goal_id":foreign})).await["isError"],
        true
    );
    let mut outside = create.clone();
    outside["goal_id"] = json!(foreign);
    assert_eq!(call("project_create_task", outside).await["isError"], true);
    let mut spoof = create.clone();
    spoof["workspace_id"] = json!("other");
    assert_eq!(call("project_create_task", spoof).await["isError"], true);
    let created = payload(call("project_create_task", create.clone()).await);
    assert_eq!(
        payload(call("project_create_task", create.clone()).await)["run_id"],
        created["run_id"]
    );
    let url = format!("http://{}/api/v1/tasks/{id}", daemon.addr);
    let task = wait(&daemon, &url, "running").await;
    let run = &task["current"];
    assert_eq!(run["goal_context"]["goal_id"], json!(goal));
    let worker = run["binding"]["session_id"].as_str().unwrap();
    let token = daemon.acp.relay().grants.token_of(worker).await.unwrap();
    let report = |name, args| project_rpc(&daemon, &token, name, args);
    let captured = tokio::time::timeout(TEST_TIMEOUT, async {
        loop {
            if let Ok(text) = std::fs::read_to_string(probe.join("prompt")) {
                break text;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    for expected in [
        "Check scores",
        "Release report",
        "Show baseline",
        "Offline only",
        &id.to_string(),
        run["id"].as_str().unwrap(),
    ] {
        assert!(captured.contains(expected), "{captured}");
    }
    let own = payload(report("project_work", json!({})).await);
    assert_eq!(own["task"]["task_id"], json!(id));
    assert_eq!(report("project_create_task", create).await["isError"], true);
    let progress = json!({"version":own["task"]["version"],"checkpoint":{"completed":["checked"]}});
    assert_eq!(
        call("project_checkpoint", progress.clone()).await["isError"],
        true
    );
    payload(report("project_checkpoint", progress.clone()).await);
    assert_eq!(
        report("project_checkpoint", progress).await["isError"],
        true
    );
    std::fs::write(probe.join("finish"), "").unwrap();
    wait(&daemon, &url, "succeeded").await;
    let result = payload(call("project_work", json!({"task_id":id})).await);
    assert_eq!(result["result"]["assistant_text"], "done");
    assert_eq!(result["task"]["status"], "needs_review");
    assert_eq!(result["checkpoint"]["completed"], json!(["checked"]));
    daemon.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn existing_sessions_bind_goals_and_race_for_one_tracked_turn() {
    let daemon = start_test_gateway().await;
    let mut input = fixture(&daemon).await;
    let http = Client::new();
    let base = format!("http://{}/api/v1", daemon.addr);
    let probe = daemon.acp.home_dir();
    let script = r#"
        read -r init
        echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{}}}'
        read -r new
        echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"existing"}}'
        n=3
        while IFS= read -r prompt; do
            printf '%s\n' "$prompt" >> "$PROBE/turns"
            if test "$n" = 4; then
                while ! test -f "$PROBE/release"; do sleep 0.02; done
            fi
            printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\n' "$n"
            n=$((n+1))
        done
    "#;
    let harness = daemon
        .acp
        .create_harness(
            &serde_json::from_value(json!({
                "name":"existing","command":"sh","args":["-c",script],"env":{"PROBE":probe}
            }))
            .unwrap(),
        )
        .await
        .unwrap();
    input["harness_id"] = json!(harness.id);
    input["await_claim"] = json!(true);
    let task_id = Uuid::new_v4();
    let url = format!("{base}/tasks/{task_id}");
    let mut scheduled = input.clone();
    scheduled["scheduled_at"] = json!(chrono::Utc::now().timestamp_millis() + 60_000);
    send(
        http.put(&url).json(&scheduled),
        &daemon.token,
        StatusCode::BAD_REQUEST,
    )
    .await;
    let task = send(http.put(&url).json(&input), &daemon.token, StatusCode::OK).await;
    assert_eq!(task["status"], "awaiting_claim");
    let create = |workspace: Value| {
        daemon.acp.create_session(
            serde_json::from_value(json!({
                "harness_id":harness.id,"workspace_id":workspace,"auto_start":false
            }))
            .unwrap(),
        )
    };
    let bind = |id: &str, goal: Value| {
        http.put(format!("{base}/acp/sessions/{id}/work"))
            .bearer_auth(&daemon.token)
            .json(&json!({"goal_id":goal}))
            .send()
    };
    let claim = |id: &str, version: Value| {
        http.post(format!("{base}/acp/sessions/{id}/claim"))
            .bearer_auth(&daemon.token)
            .json(&json!({
                "task_id":task_id,"run_id":task["current"]["id"],"version":version
            }))
            .send()
    };
    let other = daemon
        .acp
        .workspaces()
        .create(&serde_json::from_value(json!({"name":"Other"})).unwrap())
        .await
        .unwrap();
    let outside = create(json!(other.id)).await.unwrap().summary.id;
    assert_eq!(
        bind(&outside, input["goal_id"].clone())
            .await
            .unwrap()
            .status(),
        StatusCode::CONFLICT
    );
    assert_eq!(
        claim(&outside, task["version"].clone())
            .await
            .unwrap()
            .status(),
        StatusCode::CONFLICT
    );
    let a = create(input["workspace_id"].clone())
        .await
        .unwrap()
        .summary
        .id;
    let b = create(input["workspace_id"].clone())
        .await
        .unwrap()
        .summary
        .id;
    for id in [&a, &b] {
        assert_eq!(
            bind(id, input["goal_id"].clone()).await.unwrap().status(),
            StatusCode::NO_CONTENT
        );
        let previous = daemon
            .acp
            .send_prompt_tracked(id, "previous message".into())
            .await
            .unwrap();
        assert_eq!(previous.outcome.await.unwrap().stop_reason, "end_turn");
    }
    assert_eq!(
        claim(&a, json!(0)).await.unwrap().status(),
        StatusCode::CONFLICT
    );
    let (one, two) = tokio::join!(
        claim(&a, task["version"].clone()),
        claim(&b, task["version"].clone())
    );
    let mut codes = [one.unwrap().status(), two.unwrap().status()];
    codes.sort();
    assert_eq!(codes, [StatusCode::OK, StatusCode::CONFLICT]);
    let running = wait(&daemon, &url, "running").await;
    let owner = running["current"]["binding"]["session_id"]
        .as_str()
        .unwrap();
    assert_eq!(
        bind(owner, Value::Null).await.unwrap().status(),
        StatusCode::CONFLICT
    );
    send(
        http.delete(&url)
            .json(&json!({"version": running["version"]})),
        &daemon.token,
        StatusCode::CONFLICT,
    )
    .await;
    std::fs::write(probe.join("release"), b"").unwrap();
    let result = wait(&daemon, &url, "succeeded").await;
    let current = &result["current"];
    let winner = current["binding"]["session_id"].as_str().unwrap();
    assert_eq!(current["claimed_session_id"], winner);
    let detail = daemon.acp.get_session(winner).await.unwrap();
    assert!(detail.summary.live);
    assert_eq!(detail.summary.work_context.unwrap().task_id, Some(task_id));
    assert!(
        detail
            .events
            .iter()
            .any(|e| e.kind == "user_prompt" && e.payload.to_string().contains("previous message"))
    );
    let turns = std::fs::read_to_string(probe.join("turns")).unwrap();
    assert_eq!(turns.lines().count(), 3);
    assert!(turns.lines().all(|line| line.contains("Research")));
    assert_eq!(
        turns
            .lines()
            .filter(|line| line.contains(&task_id.to_string()))
            .count(),
        1
    );
    assert_eq!(
        bind(winner, Value::Null).await.unwrap().status(),
        StatusCode::NO_CONTENT
    );
    assert!(
        daemon
            .acp
            .get_session(winner)
            .await
            .unwrap()
            .summary
            .work_context
            .is_none()
    );
    let other = if winner == a { b } else { a };
    let daemon = daemon.restart_after(std::time::Duration::ZERO).await;
    assert_eq!(
        daemon
            .acp
            .get_session(&other)
            .await
            .unwrap()
            .summary
            .work_context
            .unwrap()
            .project_id,
        "p"
    );
    daemon.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn deletions_require_reviewed_versions_and_keep_chat_history() {
    let daemon = start_test_gateway().await;
    let mut input = fixture(&daemon).await;
    let base = format!("http://{}/api/v1", daemon.addr);
    let http = Client::new();
    let token = &daemon.token;
    let goal_id = input["goal_id"].as_str().unwrap().to_owned();
    let goal_url = format!("{base}/goals/{goal_id}");
    let goal = send(http.get(&goal_url), token, StatusCode::OK).await;
    let task_url = format!("{base}/tasks/{}", Uuid::new_v4());
    send(http.put(&task_url).json(&input), token, StatusCode::OK).await;
    let task = wait(&daemon, &task_url, "succeeded").await;
    let session = task["current"]["binding"]["session_id"].as_str().unwrap();
    let delete = |url: &str, body: Value| http.delete(url).bearer_auth(token).json(&body).send();
    assert_eq!(
        delete(&task_url, json!({"version":0}))
            .await
            .unwrap()
            .status(),
        StatusCode::CONFLICT
    );
    assert_eq!(
        delete(&task_url, json!({"version":task["version"]}))
            .await
            .unwrap()
            .status(),
        StatusCode::NO_CONTENT
    );
    send(http.get(&task_url), token, StatusCode::NOT_FOUND).await;
    send(
        http.put(&task_url).json(&input),
        token,
        StatusCode::CONFLICT,
    )
    .await;
    assert_eq!(
        send(http.get(format!("{base}/inbox")), token, StatusCode::OK).await,
        json!([])
    );
    let detail = daemon.acp.get_session(session).await.unwrap();
    let work = detail.summary.work_context.unwrap();
    assert_eq!(work.goal_id.to_string(), goal_id);
    assert!(work.task_id.is_none() && work.run_id.is_none());
    assert!(!detail.events.is_empty());

    let mut children = json!({});
    for scheduled in [true, false] {
        let id = Uuid::new_v4().to_string();
        input["await_claim"] = json!(!scheduled);
        input["scheduled_at"] = if scheduled {
            json!(chrono::Utc::now().timestamp_millis() + 600_000)
        } else {
            Value::Null
        };
        let child = send(
            http.put(format!("{base}/tasks/{id}")).json(&input),
            token,
            StatusCode::OK,
        )
        .await;
        children[&id] = child["version"].clone();
    }
    assert_eq!(
        delete(&goal_url, json!({"version":goal["version"]}))
            .await
            .unwrap()
            .status(),
        StatusCode::CONFLICT
    );
    assert_eq!(
        delete(&goal_url, json!({"version":0,"tasks":children}))
            .await
            .unwrap()
            .status(),
        StatusCode::CONFLICT
    );
    assert_eq!(
        send(http.get(format!("{base}/tasks")), token, StatusCode::OK)
            .await
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert_eq!(
        delete(
            &goal_url,
            json!({"version":goal["version"],"tasks":children})
        )
        .await
        .unwrap()
        .status(),
        StatusCode::NO_CONTENT
    );
    send(http.get(&goal_url), token, StatusCode::NOT_FOUND).await;
    send(
        http.put(&goal_url).json(&goal["original"]),
        token,
        StatusCode::CONFLICT,
    )
    .await;
    let daemon = daemon.restart_after(std::time::Duration::ZERO).await;
    let detail = daemon.acp.get_session(session).await.unwrap();
    assert!(detail.summary.work_context.is_none());
    assert!(!detail.events.is_empty());
    for path in ["goals", "tasks", "inbox"] {
        let all = send(
            http.get(format!("http://{}/api/v1/{path}", daemon.addr)),
            &daemon.token,
            StatusCode::OK,
        )
        .await;
        assert_eq!(all, json!([]));
    }
    daemon.stop().await;
}
